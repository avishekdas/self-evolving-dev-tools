import { estimateMessagesTokens, estimateTextTokens } from "../tokens.js";
import type { AnyToolDefinition } from "../tool.js";
import type {
  CompletionOptions,
  CompletionResult,
  Message,
  ModelEvent,
  ModelProvider,
  TokenUsage,
  ToolCall,
} from "../types.js";

export interface MockRequest {
  messages: readonly Message[];
  tools: readonly AnyToolDefinition[];
  options?: CompletionOptions;
}

export interface MockResponseSpec {
  content?: string;
  chunks?: string[];
  toolCalls?: ToolCall[];
  usage?: TokenUsage;
  delayPerChunkMs?: number;
  error?: Error;
  stallAfterChunks?: number;
}

export type MockHandler = (req: MockRequest) => MockResponseSpec | Promise<MockResponseSpec>;

export interface MockRouteOptions {
  once?: boolean;
}

export interface MockCallRecord {
  messages: Message[];
  toolNames: string[];
  options?: CompletionOptions;
}

interface MockRouteEntry {
  predicate: (req: MockRequest) => boolean;
  handler: MockHandler | MockResponseSpec;
  once: boolean;
  consumed: boolean;
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error(
    typeof signal.reason === "string" ? signal.reason : "The operation was aborted"
  );
  err.name = "AbortError";
  return err;
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function waitUntilAborted(signal?: AbortSignal): Promise<never> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (!signal) {
    return new Promise<never>(() => {});
  }
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        reject(createAbortError(signal));
      },
      { once: true }
    );
  });
}

function snapshotMessages(messages: readonly Message[]): Message[] {
  return messages.map((msg) => structuredClone(msg));
}

export class MockModelProvider implements ModelProvider {
  public readonly providerName = "mock";
  public readonly calls: MockCallRecord[] = [];

  private readonly queue: Array<MockHandler | MockResponseSpec> = [];
  private readonly routes: MockRouteEntry[] = [];

  constructor(initialResponses?: Array<MockResponseSpec | MockHandler>) {
    if (initialResponses) {
      this.queue.push(...initialResponses);
    }
  }

  public enqueue(...responses: Array<MockResponseSpec | MockHandler>): this {
    this.queue.push(...responses);
    return this;
  }

  public route(
    predicate: (req: MockRequest) => boolean,
    handler: MockHandler | MockResponseSpec,
    options?: MockRouteOptions
  ): this {
    this.routes.push({
      predicate,
      handler,
      once: options?.once ?? false,
      consumed: false,
    });
    return this;
  }

  public assertAllConsumed(): void {
    const remainingQueue = this.queue.length;
    const remainingOnceRoutes = this.routes.filter((r) => r.once && !r.consumed).length;
    if (remainingQueue > 0 || remainingOnceRoutes > 0) {
      throw new Error(
        `MockModelProvider: expected all responses to be consumed, but ${remainingQueue} queued response(s) and ${remainingOnceRoutes} once route(s) remain unused`
      );
    }
  }

  private matchHandler(req: MockRequest): MockHandler | MockResponseSpec {
    for (const route of this.routes) {
      if (route.consumed) continue;
      if (route.predicate(req)) {
        if (route.once) {
          route.consumed = true;
        }
        return route.handler;
      }
    }

    const next = this.queue.shift();
    if (next !== undefined) {
      return next;
    }

    throw new Error("MockModelProvider: no matching route or queued response available");
  }

  public async *stream(
    messages: readonly Message[],
    tools: readonly AnyToolDefinition[],
    options?: CompletionOptions
  ): AsyncIterable<ModelEvent> {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    this.calls.push({
      messages: snapshotMessages(messages),
      toolNames: tools.map((t) => t.name),
      options: options ? { ...options } : undefined,
    });

    const req: MockRequest = { messages, tools, options };
    const matched = this.matchHandler(req);
    const spec = typeof matched === "function" ? await matched(req) : matched;

    const chunks: string[] =
      spec.chunks !== undefined
        ? spec.chunks
        : spec.content !== undefined && spec.content.length > 0
          ? [spec.content]
          : [];

    if (spec.error && chunks.length === 0 && spec.stallAfterChunks === undefined) {
      throw spec.error;
    }

    if (spec.stallAfterChunks === 0) {
      await waitUntilAborted(signal);
    }

    for (let i = 0; i < chunks.length; i++) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (spec.delayPerChunkMs !== undefined && spec.delayPerChunkMs > 0) {
        await waitWithSignal(spec.delayPerChunkMs, signal);
      }
      const chunk = chunks[i]!;
      yield { type: "delta", text: chunk };

      if (spec.stallAfterChunks !== undefined && i + 1 === spec.stallAfterChunks) {
        await waitUntilAborted(signal);
      }
    }

    if (spec.error) {
      throw spec.error;
    }

    const toolCalls: ToolCall[] = spec.toolCalls ? spec.toolCalls.map((c) => structuredClone(c)) : [];
    for (const call of toolCalls) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      yield { type: "tool_call", call };
    }

    const content = spec.content ?? chunks.join("");
    const usage: TokenUsage = spec.usage
      ? { ...spec.usage }
      : {
          inputTokens: estimateMessagesTokens(messages),
          outputTokens:
            estimateTextTokens(content) +
            (toolCalls.length > 0 ? estimateTextTokens(JSON.stringify(toolCalls)) : 0),
        };

    yield {
      type: "done",
      content,
      toolCalls,
      usage,
    };
  }

  public async complete(
    messages: readonly Message[],
    tools: readonly AnyToolDefinition[],
    options?: CompletionOptions
  ): Promise<CompletionResult> {
    let result: CompletionResult | undefined;

    for await (const event of this.stream(messages, tools, options)) {
      if (event.type === "delta") {
        options?.onDelta?.(event.text);
      } else if (event.type === "done") {
        result = {
          content: event.content,
          toolCalls: event.toolCalls,
          usage: event.usage,
        };
      }
    }

    if (!result) {
      throw new Error("MockModelProvider: stream ended without a done event");
    }

    return result;
  }
}
