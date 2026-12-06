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

export interface GeminiProviderConfig {
  apiKey: string;
  baseUrl?: string;
  defaultModel?: string;
  fetchImpl?: typeof fetch;
}

interface GeminiSseChunk {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        functionCall?: {
          id?: string;
          name?: string;
          args?: Record<string, unknown>;
        };
      }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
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
  const message = `Gemini API error (${statusCode}): ${bodyText || response.statusText}`;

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

function mapMessagesToGemini(messages: readonly Message[]): {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: Array<Record<string, unknown>>;
} {
  const systemParts: string[] = [];
  const contents: Array<Record<string, unknown>> = [];
  const toolNameByCallId = new Map<string, string>();

  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content) {
        systemParts.push(msg.content);
      }
      continue;
    }

    if (msg.role === "assistant") {
      const parts: Array<Record<string, unknown>> = [];
      if (msg.content) {
        parts.push({ text: msg.content });
      }
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          toolNameByCallId.set(tc.id, tc.name);
          parts.push({
            functionCall: {
              name: tc.name,
              args: tc.arguments,
            },
          });
        }
      }
      contents.push({
        role: "model",
        parts: parts.length > 0 ? parts : [{ text: "" }],
      });
      continue;
    }

    if (msg.role === "tool") {
      const callName =
        (msg.toolCallId ? toolNameByCallId.get(msg.toolCallId) : undefined) ??
        msg.toolCallId ??
        "tool";
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: callName,
              response: { result: msg.content },
            },
          },
        ],
      });
      continue;
    }

    contents.push({
      role: "user",
      parts: [{ text: msg.content }],
    });
  }

  return {
    systemInstruction:
      systemParts.length > 0 ? { parts: [{ text: systemParts.join("\n\n") }] } : undefined,
    contents,
  };
}

export class GeminiProvider implements ModelProvider {
  public readonly providerName = "gemini";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: GeminiProviderConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = (
      config.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");
    this.defaultModel = config.defaultModel ?? "gemini-2.5-flash";
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
  }

  public async *stream(
    messages: readonly Message[],
    tools: readonly AnyToolDefinition[],
    options?: CompletionOptions
  ): AsyncIterable<ModelEvent> {
    const model = options?.model ?? this.defaultModel;
    const { systemInstruction, contents } = mapMessagesToGemini(messages);

    const body: Record<string, unknown> = { contents };
    if (systemInstruction) {
      body.systemInstruction = systemInstruction;
    }
    if (tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.jsonSchema,
          })),
        },
      ];
    }

    const generationConfig: Record<string, unknown> = {};
    if (options?.maxTokens !== undefined) {
      generationConfig.maxOutputTokens = options.maxTokens;
    }
    if (options?.responseFormat === "json") {
      generationConfig.responseMimeType = "application/json";
    }
    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig;
    }

    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.apiKey)}`;
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: options?.signal,
    });

    if (!response.ok) {
      throw await mapHttpError(response);
    }
    if (!response.body) {
      throw new LLMError("Gemini response body is empty", "server_error", { isRetryable: true });
    }

    let content = "";
    const toolCalls: ToolCall[] = [];
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
    let callCounter = 0;

    for await (const data of iterateSseDataLines(response.body)) {
      if (!data) continue;

      let chunk: GeminiSseChunk;
      try {
        chunk = JSON.parse(data) as GeminiSseChunk;
      } catch {
        continue;
      }

      if (chunk.usageMetadata) {
        if (typeof chunk.usageMetadata.promptTokenCount === "number") {
          usage.inputTokens = chunk.usageMetadata.promptTokenCount;
        }
        if (typeof chunk.usageMetadata.candidatesTokenCount === "number") {
          usage.outputTokens = chunk.usageMetadata.candidatesTokenCount;
        }
      }

      const parts = chunk.candidates?.[0]?.content?.parts;
      if (!parts) continue;

      for (const part of parts) {
        if (typeof part.text === "string" && part.text.length > 0) {
          content += part.text;
          options?.onDelta?.(part.text);
          yield { type: "delta", text: part.text };
        }
        if (part.functionCall && part.functionCall.name) {
          callCounter += 1;
          const call: ToolCall = {
            id: part.functionCall.id ?? `gemini_call_${callCounter}`,
            name: part.functionCall.name,
            arguments: part.functionCall.args ?? {},
          };
          toolCalls.push(call);
          yield { type: "tool_call", call };
        }
      }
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
