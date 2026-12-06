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

export interface OpenAIProviderConfig {
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
  fetchImpl?: typeof fetch;
}

interface OpenAISseChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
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

async function mapHttpError(response: Response, providerLabel: string): Promise<LLMError> {
  const statusCode = response.status;
  const bodyText = await response.text().catch(() => "");
  const message = `${providerLabel} API error (${statusCode}): ${bodyText || response.statusText}`;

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

function parseToolArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return {};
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

function mapMessagesToOpenAI(messages: readonly Message[]): Array<Record<string, unknown>> {
  return messages.map((msg) => {
    if (msg.role === "tool") {
      return {
        role: "tool",
        content: msg.content,
        tool_call_id: msg.toolCallId ?? "",
      };
    }
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      return {
        role: "assistant",
        content: msg.content || null,
        tool_calls: msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        })),
      };
    }
    return {
      role: msg.role,
      content: msg.content,
    };
  });
}

export class OpenAIProvider implements ModelProvider {
  public readonly providerName = "openai";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: OpenAIProviderConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.defaultModel = config.defaultModel ?? "gpt-4o";
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  public async *stream(
    messages: readonly Message[],
    tools: readonly AnyToolDefinition[],
    options?: CompletionOptions
  ): AsyncIterable<ModelEvent> {
    const body: Record<string, unknown> = {
      model: options?.model ?? this.defaultModel,
      messages: mapMessagesToOpenAI(messages),
      stream: true,
      stream_options: { include_usage: true },
    };

    if (tools.length > 0) {
      body.tools = tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.jsonSchema,
        },
      }));
    }
    if (options?.maxTokens !== undefined) {
      body.max_tokens = options.maxTokens;
    }
    if (options?.responseFormat === "json") {
      body.response_format = { type: "json_object" };
    }

    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: options?.signal,
    });

    if (!response.ok) {
      throw await mapHttpError(response, "OpenAI");
    }
    if (!response.body) {
      throw new LLMError("OpenAI response body is empty", "server_error", { isRetryable: true });
    }

    let content = "";
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    const pendingToolCalls = new Map<
      number,
      { id: string; name: string; argumentsText: string }
    >();

    for await (const data of iterateSseDataLines(response.body)) {
      if (!data || data === "[DONE]") {
        continue;
      }

      let chunk: OpenAISseChunk;
      try {
        chunk = JSON.parse(data) as OpenAISseChunk;
      } catch {
        continue;
      }

      if (chunk.usage) {
        if (typeof chunk.usage.prompt_tokens === "number") {
          usage.inputTokens = chunk.usage.prompt_tokens;
        }
        if (typeof chunk.usage.completion_tokens === "number") {
          usage.outputTokens = chunk.usage.completion_tokens;
        }
      }

      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;

      if (typeof delta.content === "string" && delta.content.length > 0) {
        content += delta.content;
        options?.onDelta?.(delta.content);
        yield { type: "delta", text: delta.content };
      }

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const existing = pendingToolCalls.get(idx) ?? {
            id: `call_${idx}`,
            name: "",
            argumentsText: "",
          };
          if (tc.id) {
            existing.id = tc.id;
          }
          if (tc.function?.name) {
            existing.name += tc.function.name;
          }
          if (tc.function?.arguments) {
            existing.argumentsText += tc.function.arguments;
          }
          pendingToolCalls.set(idx, existing);
        }
      }
    }

    const toolCalls: ToolCall[] = [];
    const sortedIndices = [...pendingToolCalls.keys()].sort((a, b) => a - b);
    for (const idx of sortedIndices) {
      const entry = pendingToolCalls.get(idx);
      if (!entry || !entry.name) continue;
      const call: ToolCall = {
        id: entry.id,
        name: entry.name,
        arguments: parseToolArgs(entry.argumentsText),
      };
      toolCalls.push(call);
      yield { type: "tool_call", call };
    }

    yield { type: "done", content, toolCalls, usage };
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
