import type { AnyToolDefinition } from "../tool.js";
import {
  LLMError,
  type CompletionOptions,
  type CompletionResult,
  type Message,
  type ModelEvent,
  type ModelProvider,
  type TokenUsage,
  type ToolCall,
} from "../types.js";

export interface AnthropicProviderConfig {
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
  fetchImpl?: typeof fetch;
}

interface AnthropicSseEvent {
  type?: string;
  index?: number;
  message?: {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
    };
  };
  content_block?: {
    type?: string;
    id?: string;
    name?: string;
    text?: string;
    input?: Record<string, unknown>;
  };
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
  };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
}

const CONTEXT_OVERFLOW_PATTERN =
  /context[_\s-]?length|maximum context|context window|too many tokens|token limit|prompt is too long|input is too long|exceeds the maximum/i;

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return undefined;
}

async function mapHttpError(response: Response): Promise<LLMError> {
  const statusCode = response.status;
  const bodyText = await response.text().catch(() => "");
  const message = `Anthropic API error (${statusCode}): ${bodyText || response.statusText}`;

  if (statusCode === 429) {
    return new LLMError(message, "rate_limit", {
      statusCode,
      retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
      isRetryable: true,
    });
  }
  if (statusCode === 401 || statusCode === 403) {
    return new LLMError(message, "auth", { statusCode, isRetryable: false });
  }
  if (statusCode === 400 && CONTEXT_OVERFLOW_PATTERN.test(bodyText)) {
    return new LLMError(message, "context_overflow", { statusCode, isRetryable: false });
  }
  if (statusCode >= 500 && statusCode < 600) {
    return new LLMError(message, "server_error", { statusCode, isRetryable: true });
  }
  return new LLMError(message, "invalid_request", { statusCode, isRetryable: false });
}

function parseJsonObject(raw: string, fallback?: Record<string, unknown>): Record<string, unknown> {
  if (!raw.trim()) return fallback ?? {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return fallback ?? {};
  }
}

async function* iterateSseDataLines(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).replace(/\r$/, "");
        buffer = buffer.slice(newlineIdx + 1);
        if (line.startsWith("data:")) {
          yield line.slice(5).trim();
        }
        newlineIdx = buffer.indexOf("\n");
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith("data:")) {
          yield rawLine.slice(5).trim();
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function mapMessagesToAnthropic(messages: readonly Message[]): {
  system?: string;
  mappedMessages: Array<Record<string, unknown>>;
} {
  const systemParts: string[] = [];
  const mappedMessages: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content) {
        systemParts.push(msg.content);
      }
      continue;
    }

    if (msg.role === "tool") {
      mappedMessages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: msg.toolCallId ?? "",
            content: msg.content,
          },
        ],
      });
      continue;
    }

    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      const blocks: Array<Record<string, unknown>> = [];
      if (msg.content) {
        blocks.push({ type: "text", text: msg.content });
      }
      for (const tc of msg.toolCalls) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: tc.arguments,
        });
      }
      mappedMessages.push({ role: "assistant", content: blocks });
      continue;
    }

    mappedMessages.push({
      role: msg.role === "assistant" ? "assistant" : "user",
      content: msg.content,
    });
  }

  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    mappedMessages,
  };
}

export class AnthropicProvider implements ModelProvider {
  public readonly providerName = "anthropic";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: AnthropicProviderConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.defaultModel = config.defaultModel ?? "claude-sonnet-4-20250514";
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  public async *stream(
    messages: readonly Message[],
    tools: readonly AnyToolDefinition[],
    options?: CompletionOptions
  ): AsyncIterable<ModelEvent> {
    const { system, mappedMessages } = mapMessagesToAnthropic(messages);

    const body: Record<string, unknown> = {
      model: options?.model ?? this.defaultModel,
      max_tokens: options?.maxTokens ?? 4096,
      stream: true,
      messages: mappedMessages,
    };

    if (system) {
      body.system = system;
    }
    if (tools.length > 0) {
      body.tools = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.jsonSchema,
      }));
    }

    const response = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
      signal: options?.signal,
    });

    if (!response.ok) {
      throw await mapHttpError(response);
    }
    if (!response.body) {
      throw new LLMError("Anthropic response body is empty", "server_error", { isRetryable: true });
    }

    let content = "";
    const toolCalls: ToolCall[] = [];
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    const activeToolBlocks = new Map<
      number,
      { id: string; name: string; jsonText: string; initialInput?: Record<string, unknown> }
    >();
    let emittedDone = false;

    const finalizeBlock = (idx: number): ToolCall | undefined => {
      const block = activeToolBlocks.get(idx);
      if (!block) return undefined;
      activeToolBlocks.delete(idx);
      const call: ToolCall = {
        id: block.id,
        name: block.name,
        arguments: parseJsonObject(block.jsonText, block.initialInput),
      };
      toolCalls.push(call);
      return call;
    };

    for await (const data of iterateSseDataLines(response.body)) {
      if (!data) continue;

      let ev: AnthropicSseEvent;
      try {
        ev = JSON.parse(data) as AnthropicSseEvent;
      } catch {
        continue;
      }

      switch (ev.type) {
        case "message_start": {
          const u = ev.message?.usage;
          if (typeof u?.input_tokens === "number") {
            usage.inputTokens = u.input_tokens;
          }
          if (typeof u?.output_tokens === "number") {
            usage.outputTokens = u.output_tokens;
          }
          break;
        }
        case "content_block_start": {
          const idx = ev.index ?? 0;
          const block = ev.content_block;
          if (block?.type === "tool_use" && block.id && block.name) {
            activeToolBlocks.set(idx, {
              id: block.id,
              name: block.name,
              jsonText: "",
              initialInput: block.input,
            });
          } else if (block?.type === "text" && block.text) {
            content += block.text;
            options?.onDelta?.(block.text);
            yield { type: "delta", text: block.text };
          }
          break;
        }
        case "content_block_delta": {
          const idx = ev.index ?? 0;
          const delta = ev.delta;
          if (delta?.type === "text_delta" && delta.text) {
            content += delta.text;
            options?.onDelta?.(delta.text);
            yield { type: "delta", text: delta.text };
          } else if (delta?.type === "input_json_delta" && delta.partial_json) {
            const block = activeToolBlocks.get(idx);
            if (block) {
              block.jsonText += delta.partial_json;
            }
          }
          break;
        }
        case "content_block_stop": {
          const idx = ev.index ?? 0;
          const call = finalizeBlock(idx);
          if (call) {
            yield { type: "tool_call", call };
          }
          break;
        }
        case "message_delta": {
          if (typeof ev.usage?.input_tokens === "number") {
            usage.inputTokens = ev.usage.input_tokens;
          }
          if (typeof ev.usage?.output_tokens === "number") {
            usage.outputTokens = ev.usage.output_tokens;
          }
          break;
        }
        case "message_stop": {
          const remainingIndices = [...activeToolBlocks.keys()].sort((a, b) => a - b);
          for (const idx of remainingIndices) {
            const call = finalizeBlock(idx);
            if (call) {
              yield { type: "tool_call", call };
            }
          }
          emittedDone = true;
          yield { type: "done", content, toolCalls, usage };
          break;
        }
        default:
          break;
      }
    }

    if (!emittedDone) {
      const remainingIndices = [...activeToolBlocks.keys()].sort((a, b) => a - b);
      for (const idx of remainingIndices) {
        const call = finalizeBlock(idx);
        if (call) {
          yield { type: "tool_call", call };
        }
      }
      yield { type: "done", content, toolCalls, usage };
    }
  }

  public async complete(
    messages: readonly Message[],
    tools: readonly AnyToolDefinition[],
    options?: CompletionOptions
  ): Promise<CompletionResult> {
    let content = "";
    let toolCalls: ToolCall[] = [];
    let usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };

    for await (const event of this.stream(messages, tools, options)) {
      if (event.type === "done") {
        content = event.content;
        toolCalls = event.toolCalls;
        usage = event.usage;
      }
    }

    return { content, toolCalls, usage };
  }
}
