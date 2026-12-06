import {
  estimateMessagesTokens,
  type Message,
  type ModelProvider,
} from "@self-evolving/core";
import type { CompactionResult } from "../types.js";

const DEFAULT_SOFT_WATERMARK = 0.75;
const DEFAULT_HARD_WATERMARK = 0.92;
const DEFAULT_KEEP_RECENT_GROUPS = 1;

const SUMMARIZATION_SYSTEM_PROMPT = [
  "You are a conversation compaction assistant.",
  "Summarize the conversation history concisely while preserving all critical details:",
  "- User identity facts (name, role, preferences)",
  "- Key decisions and conclusions reached",
  "- Exact file paths, symbol names, commands, and tool outputs",
  "- Explicit constraints, requirements, and open tasks",
  "Output only the concise summary with no preamble.",
].join("\n");

export interface BackgroundCompactionOptions {
  softWatermark?: number;
  hardWatermark?: number;
  keepRecentGroups?: number;
}

export interface BackgroundCompactionContext {
  provider: ModelProvider;
  maxContextTokens: number;
  model?: string;
  inputTokens?: number;
  signal?: AbortSignal;
}

export interface SafeCompactionBoundary {
  cutIndex: number;
  systemMessages: Message[];
  toSummarize: Message[];
  keptMessages: Message[];
}

export interface PendingSwapResult {
  applied: boolean;
  messages: Message[];
  beforeTokens?: number;
  afterTokens?: number;
  reason?: "no_pending" | "epoch_mismatch" | "invalid_cut";
}

interface PendingSwap {
  baseEpoch: number;
  cutIndex: number;
  summaryMessage: Message;
  systemMessages: Message[];
}

interface MessageGroup {
  startIndex: number;
  endIndex: number;
}

function formatMessageForSummary(message: Message): string {
  const parts: string[] = [`[${message.role}]`];
  if (message.toolCallId) {
    parts.push(`(toolCallId=${message.toolCallId})`);
  }
  if (message.content) {
    parts.push(message.content);
  }
  if (message.toolCalls && message.toolCalls.length > 0) {
    parts.push(`toolCalls=${JSON.stringify(message.toolCalls)}`);
  }
  return parts.join(" ");
}

/**
 * Partitions non-system messages into atomic turn/tool-call groups so that an
 * `assistant` message with `toolCalls` is never split from its subsequent `tool`
 * result messages. Returns a safe cut index aligned to a group boundary.
 */
export function findSafeCompactionBoundary(
  messages: readonly Message[],
  keepRecentGroups = DEFAULT_KEEP_RECENT_GROUPS
): SafeCompactionBoundary {
  const groups: MessageGroup[] = [];
  let i = 0;

  while (i < messages.length) {
    const msg = messages[i]!;
    if (msg.role === "system") {
      i++;
      continue;
    }

    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      const startIndex = i;
      i++;
      while (i < messages.length && messages[i]?.role === "tool") {
        i++;
      }
      groups.push({ startIndex, endIndex: i });
      continue;
    }

    if (msg.role === "tool") {
      // Attach any stray tool message to the previous group if one exists to avoid orphaning.
      const prev = groups[groups.length - 1];
      if (prev && prev.endIndex === i) {
        prev.endIndex = i + 1;
      } else {
        groups.push({ startIndex: i, endIndex: i + 1 });
      }
      i++;
      continue;
    }

    groups.push({ startIndex: i, endIndex: i + 1 });
    i++;
  }

  const safeKeep = Math.max(0, keepRecentGroups);
  const groupsToCompact = Math.max(0, groups.length - safeKeep);

  if (groupsToCompact === 0) {
    return {
      cutIndex: 0,
      systemMessages: messages.filter((m) => m.role === "system"),
      toSummarize: [],
      keptMessages: messages.filter((m) => m.role !== "system"),
    };
  }

  const cutIndex = groups[groupsToCompact - 1]!.endIndex;
  const prefix = messages.slice(0, cutIndex);
  const systemMessages: Message[] = [];
  const toSummarize: Message[] = [];

  for (const msg of prefix) {
    if (msg.role === "system") {
      systemMessages.push(msg);
    } else {
      toSummarize.push(msg);
    }
  }

  const keptMessages = messages.slice(cutIndex);
  return {
    cutIndex,
    systemMessages,
    toSummarize,
    keptMessages,
  };
}

export function computeContextUtilization(
  messages: readonly Message[],
  maxContextTokens: number,
  inputTokens?: number
): number {
  if (maxContextTokens <= 0) {
    return 0;
  }
  const usedTokens = inputTokens ?? estimateMessagesTokens(messages);
  return usedTokens / maxContextTokens;
}

export class BackgroundCompactionManager {
  public readonly softWatermark: number;
  public readonly hardWatermark: number;
  public readonly keepRecentGroups: number;

  private _currentEpoch = 0;
  private inFlightController: AbortController | null = null;
  private inFlightPromise: Promise<void> | null = null;
  private pendingSwap: PendingSwap | null = null;

  constructor(options: BackgroundCompactionOptions = {}) {
    this.softWatermark = options.softWatermark ?? DEFAULT_SOFT_WATERMARK;
    this.hardWatermark = options.hardWatermark ?? DEFAULT_HARD_WATERMARK;
    this.keepRecentGroups = options.keepRecentGroups ?? DEFAULT_KEEP_RECENT_GROUPS;
  }

  public get currentEpoch(): number {
    return this._currentEpoch;
  }

  public get hasInFlight(): boolean {
    return this.inFlightController !== null;
  }

  public get hasPendingSwap(): boolean {
    return this.pendingSwap !== null;
  }

  public shouldRunHardCompaction(
    messages: readonly Message[],
    maxContextTokens: number,
    inputTokens?: number
  ): boolean {
    const utilization = computeContextUtilization(messages, maxContextTokens, inputTokens);
    return utilization >= this.hardWatermark;
  }

  /**
   * Starts a single-flight background summarization task when context utilization
   * is in `[softWatermark, hardWatermark)` and no task or pending swap is active.
   */
  public maybeScheduleBackground(
    messages: readonly Message[],
    context: BackgroundCompactionContext
  ): boolean {
    if (this.inFlightController !== null || this.pendingSwap !== null) {
      return false;
    }

    const utilization = computeContextUtilization(
      messages,
      context.maxContextTokens,
      context.inputTokens
    );

    if (utilization < this.softWatermark || utilization >= this.hardWatermark) {
      return false;
    }

    const boundary = findSafeCompactionBoundary(messages, this.keepRecentGroups);
    if (boundary.toSummarize.length === 0) {
      return false;
    }

    const baseEpoch = this._currentEpoch;
    const controller = new AbortController();
    this.inFlightController = controller;

    if (context.signal) {
      if (context.signal.aborted) {
        controller.abort();
        this.inFlightController = null;
        return false;
      }
      const onParentAbort = () => controller.abort();
      context.signal.addEventListener("abort", onParentAbort, { once: true });
    }

    const transcript = boundary.toSummarize.map(formatMessageForSummary).join("\n\n");
    const summaryMessages: Message[] = [
      { role: "system", content: SUMMARIZATION_SYSTEM_PROMPT },
      {
        role: "user",
        content: `Summarize the following conversation history:\n\n${transcript}`,
      },
    ];

    let task: Promise<void> | undefined;
    task = (async () => {
      try {
        const completion = await context.provider.complete(summaryMessages, [], {
          model: context.model,
          signal: controller.signal,
        });

        // Discard if aborted, superseded, or if epoch already advanced (CAS guard)
        if (
          controller.signal.aborted ||
          this.inFlightController !== controller ||
          baseEpoch !== this._currentEpoch
        ) {
          return;
        }

        const summary = completion.content.trim();
        this.pendingSwap = {
          baseEpoch,
          cutIndex: boundary.cutIndex,
          systemMessages: boundary.systemMessages,
          summaryMessage: {
            role: "assistant",
            content: `[Conversation Summary]\n${summary}`,
          },
        };
      } catch {
        // Background compaction failures or aborts are non-fatal; hard compaction remains the safety net.
      } finally {
        if (this.inFlightController === controller) {
          this.inFlightController = null;
        }
        if (this.inFlightPromise === task) {
          this.inFlightPromise = null;
        }
      }
    })();

    this.inFlightPromise = task;
    return true;
  }

  /**
   * Waits for any currently in-flight background summarization to settle.
   */
  public async waitForInFlight(): Promise<void> {
    if (this.inFlightPromise) {
      await this.inFlightPromise;
    }
  }

  /**
   * Atomically applies a completed background summary at the start of the next turn
   * if and only if `pending.baseEpoch === this.currentEpoch` (CAS guard).
   */
  public applyPendingSwap(currentMessages: readonly Message[]): PendingSwapResult {
    if (!this.pendingSwap) {
      return {
        applied: false,
        messages: [...currentMessages],
        reason: "no_pending",
      };
    }

    const pending = this.pendingSwap;
    this.pendingSwap = null;

    if (pending.baseEpoch !== this._currentEpoch) {
      return {
        applied: false,
        messages: [...currentMessages],
        reason: "epoch_mismatch",
      };
    }

    if (pending.cutIndex > currentMessages.length) {
      return {
        applied: false,
        messages: [...currentMessages],
        reason: "invalid_cut",
      };
    }

    const beforeTokens = estimateMessagesTokens(currentMessages);
    const preservedTail = currentMessages.slice(pending.cutIndex);
    const nextMessages: Message[] = [
      ...pending.systemMessages,
      pending.summaryMessage,
      ...preservedTail,
    ];
    const afterTokens = estimateMessagesTokens(nextMessages);

    this._currentEpoch += 1;

    return {
      applied: true,
      messages: nextMessages,
      beforeTokens,
      afterTokens,
    };
  }

  /**
   * Synchronous fallback triggered when utilization >= hardWatermark.
   * Immediately aborts any in-flight background task, clears pending swaps,
   * increments `currentEpoch`, and performs boundary-aligned summarization.
   */
  public async runHardCompaction(
    messages: readonly Message[],
    context: BackgroundCompactionContext
  ): Promise<CompactionResult> {
    this.abort();
    this._currentEpoch += 1;

    const beforeTokens = estimateMessagesTokens(messages);
    const boundary = findSafeCompactionBoundary(messages, this.keepRecentGroups);

    if (boundary.toSummarize.length === 0) {
      return {
        messages: [...messages],
        compacted: false,
        beforeTokens,
        afterTokens: beforeTokens,
        strategy: "hard-background",
      };
    }

    const transcript = boundary.toSummarize.map(formatMessageForSummary).join("\n\n");
    const summaryMessages: Message[] = [
      { role: "system", content: SUMMARIZATION_SYSTEM_PROMPT },
      {
        role: "user",
        content: `Summarize the following conversation history:\n\n${transcript}`,
      },
    ];

    const completion = await context.provider.complete(summaryMessages, [], {
      model: context.model,
      signal: context.signal,
    });

    const summary = completion.content.trim();
    const compactedMessages: Message[] = [
      ...boundary.systemMessages,
      { role: "assistant", content: `[Conversation Summary]\n${summary}` },
      ...boundary.keptMessages,
    ];

    return {
      messages: compactedMessages,
      compacted: true,
      beforeTokens,
      afterTokens: estimateMessagesTokens(compactedMessages),
      strategy: "hard-background",
    };
  }

  /**
   * Aborts any in-flight background compaction and clears pending state.
   */
  public abort(): void {
    if (this.inFlightController) {
      const controller = this.inFlightController;
      this.inFlightController = null;
      controller.abort();
    }
    this.pendingSwap = null;
  }

  public shutdown(): void {
    this.abort();
  }
}
