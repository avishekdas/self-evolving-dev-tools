import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineTool } from "../src/tool.js";
import { LLMError, type AgentEvent, type Message, type ModelEvent } from "../src/types.js";
import { OpenAIProvider } from "../src/adapters/openai.js";
import { AnthropicProvider } from "../src/adapters/anthropic.js";
import { GeminiProvider } from "../src/adapters/gemini.js";
import { CopilotSdkSession, type CopilotSdkEvent, type CopilotSdkModule } from "../src/adapters/copilot-sdk.js";

function createSseResponse(chunks: string[], status = 200, headers?: Record<string, string>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: {
      "content-type": "text/event-stream",
      ...headers,
    },
  });
}

function createErrorResponse(
  status: number,
  body: string,
  headers?: Record<string, string>
): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}

const weatherTool = defineTool({
  name: "get_weather",
  description: "Get weather for a city",
  schema: z.object({
    city: z.string(),
    unit: z.enum(["c", "f"]).optional(),
  }),
  execute: async ({ city, unit }) => `Weather in ${city}: 22${unit ?? "c"}`,
});

describe("OpenAIProvider", () => {
  it("streams SSE text deltas, incremental tool_calls, and usage, and sends proper request payload", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;

    const sseChunks = [
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "Checking " } }],
      })}\n\n`,
      `data: ${JSON.stringify({
        choices: [{ delta: { content: "weather..." } }],
      })}\n\n`,
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "get_weather", arguments: '{"city":' },
                },
              ],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { arguments: '"Tokyo","unit":"c"}' },
                },
              ],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 42, completion_tokens: 17 },
      })}\n\n`,
      `data: [DONE]\n\n`,
    ];

    const fetchImpl: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return createSseResponse(sseChunks);
    };

    const provider = new OpenAIProvider({
      apiKey: "sk-test-key",
      baseUrl: "https://api.example.test/v1/",
      defaultModel: "gpt-4o-mini",
      fetchImpl,
    });

    const messages: Message[] = [
      { role: "system", content: "You are helpful." },
      { role: "user", content: "What is the weather in Tokyo?" },
    ];

    const deltas: string[] = [];
    const events: ModelEvent[] = [];
    for await (const ev of provider.stream(messages, [weatherTool], {
      onDelta: (d) => deltas.push(d),
    })) {
      events.push(ev);
    }

    expect(provider.providerName).toBe("openai");
    expect(capturedUrl).toBe("https://api.example.test/v1/chat/completions");
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("authorization")).toBe("Bearer sk-test-key");

    const parsedBody = JSON.parse(String(capturedInit?.body));
    expect(parsedBody.model).toBe("gpt-4o-mini");
    expect(parsedBody.stream).toBe(true);
    expect(parsedBody.tools).toHaveLength(1);
    expect(parsedBody.tools[0]).toEqual({
      type: "function",
      function: {
        name: "get_weather",
        description: "Get weather for a city",
        parameters: weatherTool.jsonSchema,
      },
    });

    expect(deltas).toEqual(["Checking ", "weather..."]);
    expect(events).toEqual([
      { type: "delta", text: "Checking " },
      { type: "delta", text: "weather..." },
      {
        type: "tool_call",
        call: {
          id: "call_1",
          name: "get_weather",
          arguments: { city: "Tokyo", unit: "c" },
        },
      },
      {
        type: "done",
        content: "Checking weather...",
        toolCalls: [
          {
            id: "call_1",
            name: "get_weather",
            arguments: { city: "Tokyo", unit: "c" },
          },
        ],
        usage: { inputTokens: 42, outputTokens: 17 },
      },
    ]);
  });

  it("complete() aggregates streamed content, toolCalls, and usage", async () => {
    const fetchImpl: typeof fetch = async () =>
      createSseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Hello" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: " world" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`,
        `data: [DONE]\n\n`,
      ]);

    const provider = new OpenAIProvider({ apiKey: "sk-test", fetchImpl });
    const result = await provider.complete([{ role: "user", content: "Hi" }], []);

    expect(result).toEqual({
      content: "Hello world",
      toolCalls: [],
      usage: { inputTokens: 10, outputTokens: 5 },
    });
  });

  it("maps HTTP 429 with Retry-After header to retryable rate_limit LLMError", async () => {
    const fetchImpl: typeof fetch = async () =>
      createErrorResponse(429, JSON.stringify({ error: { message: "Rate limit exceeded" } }), {
        "Retry-After": "3",
      });

    const provider = new OpenAIProvider({ apiKey: "sk-test", fetchImpl });

    await expect(provider.complete([{ role: "user", content: "Hi" }], [])).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(LLMError);
        const llmErr = err as LLMError;
        expect(llmErr.code).toBe("rate_limit");
        expect(llmErr.statusCode).toBe(429);
        expect(llmErr.retryAfterMs).toBe(3000);
        expect(llmErr.isRetryable).toBe(true);
        return true;
      }
    );
  });

  it("maps HTTP 400 context-length error to non-retryable context_overflow LLMError", async () => {
    const fetchImpl: typeof fetch = async () =>
      createErrorResponse(
        400,
        JSON.stringify({
          error: {
            code: "context_length_exceeded",
            message: "This model's maximum context length is 8192 tokens.",
          },
        })
      );

    const provider = new OpenAIProvider({ apiKey: "sk-test", fetchImpl });

    await expect(provider.complete([{ role: "user", content: "Hi" }], [])).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(LLMError);
        const llmErr = err as LLMError;
        expect(llmErr.code).toBe("context_overflow");
        expect(llmErr.statusCode).toBe(400);
        expect(llmErr.isRetryable).toBe(false);
        return true;
      }
    );
  });

  it("maps HTTP 401/403 to non-retryable auth LLMError and 5xx to retryable server_error LLMError", async () => {
    const authProvider = new OpenAIProvider({
      apiKey: "bad-key",
      fetchImpl: async () => createErrorResponse(401, "Invalid API key"),
    });

    await expect(authProvider.complete([{ role: "user", content: "Hi" }], [])).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(LLMError);
        const llmErr = err as LLMError;
        expect(llmErr.code).toBe("auth");
        expect(llmErr.statusCode).toBe(401);
        expect(llmErr.isRetryable).toBe(false);
        return true;
      }
    );

    const serverProvider = new OpenAIProvider({
      apiKey: "sk-test",
      fetchImpl: async () => createErrorResponse(503, "Service unavailable"),
    });

    await expect(serverProvider.complete([{ role: "user", content: "Hi" }], [])).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(LLMError);
        const llmErr = err as LLMError;
        expect(llmErr.code).toBe("server_error");
        expect(llmErr.statusCode).toBe(503);
        expect(llmErr.isRetryable).toBe(true);
        return true;
      }
    );
  });
});

describe("AnthropicProvider", () => {
  it("streams SSE text deltas, tool_use JSON accumulation, and usage while separating system prompt", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;

    const sseChunks = [
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: { usage: { input_tokens: 55, output_tokens: 1 } },
      })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Looking up " },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Paris." },
      })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({
        type: "content_block_stop",
        index: 0,
      })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_01", name: "get_weather", input: {} },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"city":"Pa' },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: 'ris"}' },
      })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({
        type: "content_block_stop",
        index: 1,
      })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        usage: { output_tokens: 28 },
      })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({
        type: "message_stop",
      })}\n\n`,
    ];

    const fetchImpl: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return createSseResponse(sseChunks);
    };

    const provider = new AnthropicProvider({
      apiKey: "ant-test-key",
      baseUrl: "https://anthropic.example.test",
      defaultModel: "claude-sonnet-4-20250514",
      fetchImpl,
    });

    const messages: Message[] = [
      { role: "system", content: "Be concise." },
      { role: "user", content: "Weather in Paris?" },
    ];

    const events: ModelEvent[] = [];
    for await (const ev of provider.stream(messages, [weatherTool])) {
      events.push(ev);
    }

    expect(provider.providerName).toBe("anthropic");
    expect(capturedUrl).toBe("https://anthropic.example.test/v1/messages");
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("x-api-key")).toBe("ant-test-key");
    expect(headers.get("anthropic-version")).toBe("2023-06-01");

    const parsedBody = JSON.parse(String(capturedInit?.body));
    expect(parsedBody.system).toBe("Be concise.");
    expect(parsedBody.messages).toEqual([{ role: "user", content: "Weather in Paris?" }]);
    expect(parsedBody.stream).toBe(true);
    expect(parsedBody.tools).toEqual([
      {
        name: "get_weather",
        description: "Get weather for a city",
        input_schema: weatherTool.jsonSchema,
      },
    ]);

    expect(events).toEqual([
      { type: "delta", text: "Looking up " },
      { type: "delta", text: "Paris." },
      {
        type: "tool_call",
        call: {
          id: "toolu_01",
          name: "get_weather",
          arguments: { city: "Paris" },
        },
      },
      {
        type: "done",
        content: "Looking up Paris.",
        toolCalls: [
          {
            id: "toolu_01",
            name: "get_weather",
            arguments: { city: "Paris" },
          },
        ],
        usage: { inputTokens: 55, outputTokens: 28 },
      },
    ]);
  });

  it("maps Anthropic HTTP errors consistently", async () => {
    const provider = new AnthropicProvider({
      apiKey: "ant-test",
      fetchImpl: async () =>
        createErrorResponse(400, JSON.stringify({ error: { message: "prompt is too long: 210000 tokens > 200000" } })),
    });

    await expect(provider.complete([{ role: "user", content: "Hi" }], [])).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(LLMError);
        const llmErr = err as LLMError;
        expect(llmErr.code).toBe("context_overflow");
        expect(llmErr.isRetryable).toBe(false);
        return true;
      }
    );
  });
});

describe("GeminiProvider", () => {
  it("streams SSE text deltas, functionCall parts, and usageMetadata", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;

    const sseChunks = [
      `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: "Checking " }] } }],
      })}\n\n`,
      `data: ${JSON.stringify({
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                { text: "London." },
                { functionCall: { name: "get_weather", args: { city: "London" } } },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 33, candidatesTokenCount: 19 },
      })}\n\n`,
    ];

    const fetchImpl: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return createSseResponse(sseChunks);
    };

    const provider = new GeminiProvider({
      apiKey: "gem-key-123",
      baseUrl: "https://gemini.example.test/v1beta",
      defaultModel: "gemini-2.5-flash",
      fetchImpl,
    });

    const messages: Message[] = [
      { role: "system", content: "Act as a weather bot." },
      { role: "user", content: "Weather in London?" },
    ];

    const events: ModelEvent[] = [];
    for await (const ev of provider.stream(messages, [weatherTool])) {
      events.push(ev);
    }

    expect(provider.providerName).toBe("gemini");
    expect(capturedUrl).toBe(
      "https://gemini.example.test/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse&key=gem-key-123"
    );

    const parsedBody = JSON.parse(String(capturedInit?.body));
    expect(parsedBody.systemInstruction).toEqual({
      parts: [{ text: "Act as a weather bot." }],
    });
    expect(parsedBody.contents).toEqual([
      { role: "user", parts: [{ text: "Weather in London?" }] },
    ]);
    expect(parsedBody.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "get_weather",
            description: "Get weather for a city",
            parameters: weatherTool.jsonSchema,
          },
        ],
      },
    ]);

    expect(events[0]).toEqual({ type: "delta", text: "Checking " });
    expect(events[1]).toEqual({ type: "delta", text: "London." });
    expect(events[2]).toMatchObject({
      type: "tool_call",
      call: {
        name: "get_weather",
        arguments: { city: "London" },
      },
    });
    expect(events[3]).toMatchObject({
      type: "done",
      content: "Checking London.",
      usage: { inputTokens: 33, outputTokens: 19 },
    });
  });

  it("maps Gemini HTTP 429 and 403 errors to LLMError", async () => {
    const rateLimited = new GeminiProvider({
      apiKey: "gem-key",
      fetchImpl: async () =>
        createErrorResponse(429, "Quota exceeded", { "Retry-After": "12" }),
    });

    await expect(rateLimited.complete([{ role: "user", content: "Hi" }], [])).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(LLMError);
        const llmErr = err as LLMError;
        expect(llmErr.code).toBe("rate_limit");
        expect(llmErr.retryAfterMs).toBe(12000);
        expect(llmErr.isRetryable).toBe(true);
        return true;
      }
    );

    const forbidden = new GeminiProvider({
      apiKey: "bad-key",
      fetchImpl: async () => createErrorResponse(403, "API key not valid"),
    });

    await expect(forbidden.complete([{ role: "user", content: "Hi" }], [])).rejects.toSatisfy(
      (err: unknown) => {
        expect(err).toBeInstanceOf(LLMError);
        const llmErr = err as LLMError;
        expect(llmErr.code).toBe("auth");
        expect(llmErr.statusCode).toBe(403);
        expect(llmErr.isRetryable).toBe(false);
        return true;
      }
    );
  });
});

describe("CopilotSdkSession", () => {
  it("lazily imports SDK, registers tools via defineTool, streams delta/done, tracks history, and supports abort/close", async () => {
    const registeredTools: Array<{
      name: string;
      description: string;
      parameters: unknown;
      handler: (args: unknown) => Promise<string> | string;
    }> = [];
    let createdSessionConfig: Record<string, unknown> | undefined;
    const listeners: Array<(event: CopilotSdkEvent) => void> = [];
    const abortSpy = vi.fn();
    const destroySpy = vi.fn();
    const stopSpy = vi.fn();
    const startSpy = vi.fn();

    const mockSdk: CopilotSdkModule = {
      defineTool: (name, spec) => {
        const entry = { name, ...spec };
        registeredTools.push(entry);
        return entry;
      },
      CopilotClient: class {
        async start() {
          startSpy();
        }
        async stop() {
          stopSpy();
        }
        async createSession(config: Record<string, unknown>) {
          createdSessionConfig = config;
          return {
            on(handler: (event: CopilotSdkEvent) => void) {
              listeners.push(handler);
              return () => {
                const idx = listeners.indexOf(handler);
                if (idx >= 0) listeners.splice(idx, 1);
              };
            },
            async send({ prompt }: { prompt: string }) {
              queueMicrotask(() => {
                for (const fn of [...listeners]) {
                  fn({ type: "assistant.message_delta", data: { deltaContent: `Echo: ` } });
                  fn({ type: "assistant.message_delta", data: { deltaContent: prompt } });
                  fn({ type: "session.idle" });
                }
              });
            },
            abort: abortSpy,
            destroy: destroySpy,
          };
        }
      },
    };

    const session = new CopilotSdkSession({
      model: "gpt-4.1",
      systemPrompt: "Be helpful.",
      tools: [weatherTool],
      importSdk: async () => mockSdk,
    });

    const events: AgentEvent[] = [];
    for await (const ev of session.send("Hello Copilot")) {
      events.push(ev);
    }

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(registeredTools).toHaveLength(1);
    expect(registeredTools[0]?.name).toBe("get_weather");
    expect(registeredTools[0]?.description).toBe("Get weather for a city");
    expect(registeredTools[0]?.parameters).toBe(weatherTool.schema);

    // Verify handler delegates to executeRaw
    const toolResult = await registeredTools[0]?.handler({ city: "Berlin" });
    expect(toolResult).toBe("Weather in Berlin: 22c");

    expect(createdSessionConfig).toMatchObject({
      model: "gpt-4.1",
      systemMessage: { content: "Be helpful." },
    });

    expect(events).toEqual([
      { type: "delta", text: "Echo: " },
      { type: "delta", text: "Hello Copilot" },
      { type: "done", content: "Echo: Hello Copilot" },
    ]);

    expect(session.getHistory()).toEqual([
      { role: "user", content: "Hello Copilot" },
      { role: "assistant", content: "Echo: Hello Copilot" },
    ]);

    session.abort();
    expect(abortSpy).toHaveBeenCalledTimes(1);

    await session.close();
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it("throws a clear non-retryable LLMError when @github/copilot-sdk is not installed", async () => {
    const session = new CopilotSdkSession({
      importSdk: async () => {
        throw new Error("Cannot find package '@github/copilot-sdk'");
      },
    });

    const run = async () => {
      for await (const _ev of session.send("Hi")) {
        // no-op
      }
    };

    await expect(run()).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(LLMError);
      const llmErr = err as LLMError;
      expect(llmErr.code).toBe("invalid_request");
      expect(llmErr.isRetryable).toBe(false);
      expect(llmErr.message).toContain("@github/copilot-sdk");
      return true;
    });
  });
});
