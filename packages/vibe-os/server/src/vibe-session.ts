import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  defineTool,
  type AnyToolDefinition,
  type Message,
  type ModelProvider,
} from "@self-evolving/core";
import {
  SAFE_SET_ATTR_EXACT,
  type DiffOp,
  type FilePickerRpcRequest,
  type FilePickerRpcResponse,
  type UiEvent,
} from "@self-evolving/vibe-os-shared";
import { createComputeTools } from "./compute-tools.js";
import { extractInitialHtml, parseDiffOps } from "./diff-parser.js";
import { resolveJsonDiffWithRetry } from "./json-diff.js";
import type { PendingRpcRecord, VibeServerEmitter } from "./types.js";

const DEFAULT_FILE_PICKER_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TOOL_ROUNDS = 8;
const DEFAULT_MAX_DIFF_RETRIES = 2;

export type VibeDiffMode = "xml" | "json";

export interface VibeWindowActorOptions {
  windowId: string;
  appName: string;
  appDescription?: string;
  initialPrompt?: string;
  provider: ModelProvider;
  emit: VibeServerEmitter;
  model?: string;
  filePickerTimeoutMs?: number;
  maxToolRounds?: number;
  hardened?: boolean;
  diffMode?: VibeDiffMode;
  enableComputeTools?: boolean;
  maxDiffRetries?: number;
}

export interface VibeWindowState {
  readonly windowId: string;
  readonly appName: string;
  readonly domVersion: number;
  readonly busy: boolean;
  readonly closed: boolean;
  readonly pendingRpcCount: number;
}

function buildSystemPrompt(
  appName: string,
  appDescription: string | undefined,
  diffMode: VibeDiffMode,
  enableComputeTools: boolean
): string {
  const descLine = appDescription ? `Description: ${appDescription}\n` : "";
  const safeAttrList = `${Array.from(SAFE_SET_ATTR_EXACT).join(", ")}, aria-*, data-*`;

  const diffInstructions =
    diffMode === "json"
      ? [
          'On subsequent UI events, respond ONLY with valid JSON matching DiffOp[] or {"ops": DiffOp[]} using:',
          '  {"op": "replace", "targetId": "targetId", "html": "..."}',
          '  {"op": "append", "targetId": "targetId", "html": "..."}',
          '  {"op": "remove", "targetId": "targetId"}',
          `  {"op": "setAttr", "targetId": "targetId", "name": "attr", "value": "val"} (allowed attrs: ${safeAttrList})`,
        ]
      : [
          "On subsequent UI events, respond ONLY with minimal XML diff operations using:",
          '  <replace id="targetId">...</replace>',
          '  <append id="targetId">...</append>',
          '  <remove id="targetId" />',
          '  <set-attr id="targetId" name="attr" value="val" />',
        ];

  const toolInstructions = enableComputeTools
    ? "Use open_file and save_file for OS file dialogs, and use math_eval, date_calc, and query_records for deterministic arithmetic, UTC calendar math, and record queries."
    : "You may invoke the open_file and save_file tools when the user requests opening or saving files.";

  return [
    `You are the UI runtime for the Vibe OS desktop app "${appName}".`,
    descLine.trim(),
    "On the initial render, return clean, self-contained semantic HTML with stable id attributes on interactive elements (no <script> or inline event handlers).",
    ...diffInstructions,
    toolInstructions,
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

function formatUiEventPrompt(event: UiEvent): string {
  return JSON.stringify({
    type: "ui_event",
    eventType: event.eventType,
    targetId: event.targetId,
    targetTag: event.targetTag,
    value: event.value,
    checked: event.checked,
    key: event.key,
    baseDomVersion: event.baseDomVersion,
    formState: event.formState,
  });
}

function isAbortLikeError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return err.name === "AbortError" || /aborted|window closed/i.test(err.message);
}

/**
 * Per-window single-concurrency actor (DS-3) with monotonic domVersion fencing
 * and serialized tool-wait file picker RPCs.
 */
export class VibeWindowActor {
  public readonly windowId: string;
  public readonly appName: string;

  private readonly appDescription?: string;
  private readonly initialPrompt?: string;
  private readonly provider: ModelProvider;
  private readonly emit: VibeServerEmitter;
  private readonly model?: string;
  private readonly filePickerTimeoutMs: number;
  private readonly maxToolRounds: number;
  private readonly diffMode: VibeDiffMode;
  private readonly enableComputeTools: boolean;
  private readonly maxDiffRetries: number;

  private readonly messages: Message[];
  private readonly tools: AnyToolDefinition[];
  private readonly pendingRpcs = new Map<string, PendingRpcRecord>();

  private domVersion = 0;
  private busy = false;
  private closed = false;
  private activeAbortController: AbortController | null = null;
  private currentToolCallId = "";

  private turnChain: Promise<void> = Promise.resolve();
  private modalChain: Promise<void> = Promise.resolve();

  constructor(options: VibeWindowActorOptions) {
    this.windowId = options.windowId;
    this.appName = options.appName;
    this.appDescription = options.appDescription;
    this.initialPrompt = options.initialPrompt;
    this.provider = options.provider;
    this.emit = options.emit;
    this.model = options.model;
    this.filePickerTimeoutMs = options.filePickerTimeoutMs ?? DEFAULT_FILE_PICKER_TIMEOUT_MS;
    this.maxToolRounds = options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
    this.diffMode = options.diffMode ?? (options.hardened ? "json" : "xml");
    this.enableComputeTools = options.enableComputeTools ?? Boolean(options.hardened);
    this.maxDiffRetries = options.maxDiffRetries ?? DEFAULT_MAX_DIFF_RETRIES;

    this.messages = [
      {
        role: "system",
        content: buildSystemPrompt(
          this.appName,
          this.appDescription,
          this.diffMode,
          this.enableComputeTools
        ),
      },
    ];
    this.tools = this.createTools();
  }

  public getState(): VibeWindowState {
    return {
      windowId: this.windowId,
      appName: this.appName,
      domVersion: this.domVersion,
      busy: this.busy,
      closed: this.closed,
      pendingRpcCount: this.pendingRpcs.size,
    };
  }

  public open(): Promise<void> {
    return this.enqueueTurn(async () => {
      if (this.closed) {
        return;
      }

      const prompt =
        this.initialPrompt ??
        `Render the initial HTML UI for "${this.appName}"${
          this.appDescription ? `: ${this.appDescription}` : ""
        }.`;

      this.messages.push({ role: "user", content: prompt });

      const finalContent = await this.runModelWithTools();
      if (this.closed) {
        return;
      }

      const html = extractInitialHtml(finalContent);
      this.domVersion = 1;
      this.emit({
        type: "window_init",
        windowId: this.windowId,
        appName: this.appName,
        html,
        domVersion: this.domVersion,
      });
    });
  }

  public handleUiEvent(event: UiEvent): Promise<void> {
    if (this.closed || event.windowId !== this.windowId) {
      return Promise.resolve();
    }
    if (event.baseDomVersion < this.domVersion) {
      return Promise.resolve();
    }

    return this.enqueueTurn(
      async () => {
        this.messages.push({
          role: "user",
          content: formatUiEventPrompt(event),
        });

        const finalContent = await this.runModelWithTools();
        if (this.closed) {
          return;
        }

        const ops = await this.resolveDiffOps(finalContent);
        if (this.closed) {
          return;
        }

        if (ops.length > 0) {
          this.domVersion += 1;
          this.emit({
            type: "window_diff",
            windowId: this.windowId,
            targetDomVersion: this.domVersion,
            ops,
          });
        }
      },
      () => event.baseDomVersion < this.domVersion
    );
  }

  private async resolveDiffOps(initialContent: string): Promise<DiffOp[]> {
    if (this.diffMode !== "json") {
      return parseDiffOps(initialContent);
    }

    const result = await resolveJsonDiffWithRetry({
      initialContent,
      maxRetries: this.maxDiffRetries,
      requestRetry: async (retryPrompt) => {
        if (this.closed) {
          return "[]";
        }
        this.messages.push({ role: "user", content: retryPrompt });
        return await this.runModelWithTools();
      },
    });

    if (!result.ok) {
      throw new Error(`Invalid JSON diff after ${result.attempts} attempt(s): ${result.error}`);
    }

    return result.ops;
  }

  public resolveFilePickerRpc(response: FilePickerRpcResponse): boolean {
    if (response.windowId !== this.windowId) {
      return false;
    }
    const record = this.pendingRpcs.get(response.rpcId);
    if (!record) {
      return false;
    }
    clearTimeout(record.timer);
    this.pendingRpcs.delete(response.rpcId);
    record.resolve(response);
    return true;
  }

  public close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;

    if (this.activeAbortController) {
      this.activeAbortController.abort(new Error("Window closed"));
      this.activeAbortController = null;
    }

    const abortErr = new Error(`Window "${this.windowId}" closed`);
    abortErr.name = "AbortError";

    for (const [rpcId, record] of this.pendingRpcs.entries()) {
      clearTimeout(record.timer);
      this.pendingRpcs.delete(rpcId);
      record.reject(abortErr);
    }
  }

  public disconnect(): void {
    this.close();
  }

  private enqueueTurn(
    task: () => Promise<void>,
    shouldSkip?: () => boolean
  ): Promise<void> {
    const next = this.turnChain.then(async () => {
      if (this.closed || shouldSkip?.()) {
        return;
      }

      this.busy = true;
      this.emit({
        type: "window_busy",
        windowId: this.windowId,
        busy: true,
      });

      const controller = new AbortController();
      this.activeAbortController = controller;

      try {
        await task();
      } catch (err) {
        if (!this.closed && !isAbortLikeError(err)) {
          const message = err instanceof Error ? err.message : String(err);
          this.emit({
            type: "window_error",
            windowId: this.windowId,
            message,
          });
        }
      } finally {
        if (this.activeAbortController === controller) {
          this.activeAbortController = null;
        }
        this.busy = false;
        if (!this.closed) {
          this.emit({
            type: "window_busy",
            windowId: this.windowId,
            busy: false,
          });
        }
      }
    });

    this.turnChain = next.catch(() => {
      // Keep the serial chain alive across unexpected rejections
    });

    return next;
  }

  private async runModelWithTools(): Promise<string> {
    for (let round = 0; round < this.maxToolRounds; round++) {
      if (this.closed) {
        return "";
      }

      const signal = this.activeAbortController?.signal;
      const result = await this.provider.complete(this.messages, this.tools, {
        model: this.model,
        signal,
      });

      if (this.closed) {
        return "";
      }

      this.messages.push({
        role: "assistant",
        content: result.content,
        ...(result.toolCalls.length > 0 ? { toolCalls: result.toolCalls } : {}),
      });

      if (result.toolCalls.length === 0) {
        return result.content;
      }

      for (const call of result.toolCalls) {
        if (this.closed) {
          return "";
        }
        const tool = this.tools.find((t) => t.name === call.name);
        let toolOutput: string;
        if (!tool) {
          toolOutput = `Unknown tool "${call.name}"`;
        } else {
          this.currentToolCallId = call.id;
          try {
            toolOutput = await tool.executeRaw(call.arguments);
          } finally {
            this.currentToolCallId = "";
          }
        }

        if (this.closed) {
          return "";
        }

        this.messages.push({
          role: "tool",
          toolCallId: call.id,
          content: toolOutput,
        });
      }
    }

    throw new Error(`Exceeded maximum tool rounds (${this.maxToolRounds})`);
  }

  private createTools(): AnyToolDefinition[] {
    const openFileTool = defineTool({
      name: "open_file",
      description:
        "Prompt the user with the OS file picker to open a file and return its filename and contents.",
      capability: "read-only",
      schema: z.object({
        prompt: z.string().optional(),
        suggestedFilename: z.string().optional(),
      }),
      execute: async (args) => {
        const response = await this.requestFilePickerRpc({
          kind: "open_file",
          prompt: args.prompt,
          suggestedFilename: args.suggestedFilename,
        });
        if (response.status === "cancelled") {
          return "User cancelled file picker";
        }
        if (response.status === "error") {
          return `File picker error: ${response.error ?? "unknown error"}`;
        }
        return JSON.stringify({
          status: "ok",
          filename: response.filename ?? "",
          content: response.content ?? "",
        });
      },
    });

    const saveFileTool = defineTool({
      name: "save_file",
      description:
        "Prompt the user with the OS file picker to save text content to a file.",
      capability: "workspace-write",
      schema: z.object({
        suggestedFilename: z.string().optional(),
        content: z.string(),
        prompt: z.string().optional(),
      }),
      execute: async (args) => {
        const response = await this.requestFilePickerRpc({
          kind: "save_file",
          suggestedFilename: args.suggestedFilename,
          content: args.content,
          prompt: args.prompt,
        });
        if (response.status === "cancelled") {
          return "User cancelled file picker";
        }
        if (response.status === "error") {
          return `File picker error: ${response.error ?? "unknown error"}`;
        }
        return JSON.stringify({
          status: "ok",
          filename: response.filename ?? args.suggestedFilename ?? "",
        });
      },
    });

    const tools: AnyToolDefinition[] = [openFileTool, saveFileTool];
    if (this.enableComputeTools) {
      tools.push(...createComputeTools());
    }
    return tools;
  }

  private requestFilePickerRpc(params: {
    kind: "open_file" | "save_file";
    suggestedFilename?: string;
    content?: string;
    prompt?: string;
  }): Promise<FilePickerRpcResponse> {
    const toolCallId = this.currentToolCallId || `tc-${randomUUID()}`;

    const runModal = (): Promise<FilePickerRpcResponse> => {
      if (this.closed) {
        const err = new Error(`Window "${this.windowId}" closed`);
        err.name = "AbortError";
        return Promise.reject(err);
      }

      const rpcId = `rpc-${randomUUID()}`;
      const request: FilePickerRpcRequest = {
        rpcId,
        windowId: this.windowId,
        toolCallId,
        kind: params.kind,
        ...(params.suggestedFilename !== undefined
          ? { suggestedFilename: params.suggestedFilename }
          : {}),
        ...(params.content !== undefined ? { content: params.content } : {}),
        ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
      };

      return new Promise<FilePickerRpcResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingRpcs.delete(rpcId);
          reject(
            new Error(
              `File picker RPC "${rpcId}" timed out after ${this.filePickerTimeoutMs}ms`
            )
          );
        }, this.filePickerTimeoutMs);

        const record: PendingRpcRecord = {
          rpcId,
          windowId: this.windowId,
          toolCallId,
          request,
          resolve,
          reject,
          timer,
        };

        this.pendingRpcs.set(rpcId, record);

        this.emit({
          type: "file_picker_request",
          rpc: request,
        });
      });
    };

    const resultPromise = this.modalChain.then(runModal, runModal);
    this.modalChain = resultPromise.then(
      () => undefined,
      () => undefined
    );

    return resultPromise;
  }
}

export interface VibeSessionManagerOptions {
  provider: ModelProvider;
  emit: VibeServerEmitter;
  model?: string;
  filePickerTimeoutMs?: number;
  maxToolRounds?: number;
  hardened?: boolean;
  diffMode?: VibeDiffMode;
  enableComputeTools?: boolean;
  maxDiffRetries?: number;
}

export interface OpenWindowOptions {
  windowId: string;
  appName: string;
  appDescription?: string;
  initialPrompt?: string;
}

/**
 * Manages multiple isolated `VibeWindowActor` instances keyed by `windowId`.
 */
export class VibeSessionManager {
  private readonly options: VibeSessionManagerOptions;
  private readonly actors = new Map<string, VibeWindowActor>();

  constructor(options: VibeSessionManagerOptions) {
    this.options = options;
  }

  public async openWindow(params: OpenWindowOptions): Promise<VibeWindowActor> {
    const existing = this.actors.get(params.windowId);
    if (existing) {
      existing.close();
      this.actors.delete(params.windowId);
    }

    const actor = new VibeWindowActor({
      windowId: params.windowId,
      appName: params.appName,
      appDescription: params.appDescription,
      initialPrompt: params.initialPrompt,
      provider: this.options.provider,
      emit: this.options.emit,
      model: this.options.model,
      filePickerTimeoutMs: this.options.filePickerTimeoutMs,
      maxToolRounds: this.options.maxToolRounds,
      hardened: this.options.hardened,
      diffMode: this.options.diffMode,
      enableComputeTools: this.options.enableComputeTools,
      maxDiffRetries: this.options.maxDiffRetries,
    });

    this.actors.set(params.windowId, actor);
    await actor.open();
    return actor;
  }

  public handleUiEvent(event: UiEvent): Promise<void> {
    const actor = this.actors.get(event.windowId);
    if (!actor) {
      return Promise.resolve();
    }
    return actor.handleUiEvent(event);
  }

  public resolveFilePickerRpc(response: FilePickerRpcResponse): boolean {
    const actor = this.actors.get(response.windowId);
    if (!actor) {
      return false;
    }
    return actor.resolveFilePickerRpc(response);
  }

  public closeWindow(windowId: string): void {
    const actor = this.actors.get(windowId);
    if (!actor) {
      return;
    }
    actor.close();
    this.actors.delete(windowId);
  }

  public closeAll(): void {
    for (const actor of this.actors.values()) {
      actor.close();
    }
    this.actors.clear();
  }

  public disconnect(): void {
    this.closeAll();
  }

  public getWindowState(windowId: string): VibeWindowState | undefined {
    return this.actors.get(windowId)?.getState();
  }

  public getActor(windowId: string): VibeWindowActor | undefined {
    return this.actors.get(windowId);
  }
}
