import type { AnyToolDefinition } from "./tool.js";
import type { Message, Role, TokenUsage, ToolCall, ToolCapability } from "./protocol/index.js";

export type { Message, Role, TokenUsage, ToolCall, ToolCapability };

export type LLMErrorCode =
  | "context_overflow"
  | "rate_limit"
  | "server_error"
  | "timeout"
  | "auth"
  | "invalid_request";

export interface LLMErrorOptions {
  statusCode?: number;
  retryAfterMs?: number;
  isRetryable?: boolean;
  cause?: unknown;
}

const DEFAULT_RETRYABLE_CODES = new Set<LLMErrorCode>(["rate_limit", "server_error", "timeout"]);

export class LLMError extends Error {
  public readonly code: LLMErrorCode;
  public readonly statusCode?: number;
  public readonly retryAfterMs?: number;
  public readonly isRetryable: boolean;

  constructor(message: string, code: LLMErrorCode, options?: LLMErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "LLMError";
    this.code = code;
    this.statusCode = options?.statusCode;
    this.retryAfterMs = options?.retryAfterMs;
    this.isRetryable = options?.isRetryable ?? DEFAULT_RETRYABLE_CODES.has(code);
  }
}

export interface CompletionOptions {
  model?: string;
  signal?: AbortSignal;
  maxTokens?: number;
  responseFormat?: "text" | "json";
  onDelta?: (chunk: string) => void;
}

export interface CompletionResult {
  content: string;
  toolCalls: ToolCall[];
  usage: TokenUsage;
}

export type ModelEvent =
  | { type: "delta"; text: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "done"; content: string; toolCalls: ToolCall[]; usage: TokenUsage };

export interface ModelProvider {
  readonly providerName: string;
  stream(
    messages: readonly Message[],
    tools: readonly AnyToolDefinition[],
    options?: CompletionOptions
  ): AsyncIterable<ModelEvent>;
  complete(
    messages: readonly Message[],
    tools: readonly AnyToolDefinition[],
    options?: CompletionOptions
  ): Promise<CompletionResult>;
}

export type AgentEvent =
  | { type: "delta"; text: string }
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; result: string; isError?: boolean }
  | { type: "compaction"; beforeTokens: number; afterTokens: number; strategy: string }
  | { type: "done"; content: string; usage?: TokenUsage };

export interface AgentSession {
  send(userInput: string, options?: { signal?: AbortSignal }): AsyncIterable<AgentEvent>;
  abort(): void;
  getHistory(): readonly Message[];
}
