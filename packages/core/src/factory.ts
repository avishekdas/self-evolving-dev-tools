import { AnthropicProvider } from "./adapters/anthropic.js";
import { CopilotSdkSession, type CopilotSdkSessionConfig } from "./adapters/copilot-sdk.js";
import { GeminiProvider } from "./adapters/gemini.js";
import { MockModelProvider } from "./adapters/mock.js";
import { OpenAIProvider } from "./adapters/openai.js";
import { ResilientModelProvider, type ResilientProviderOptions } from "./resilience.js";
import type { AnyToolDefinition } from "./tool.js";
import { LLMError, type AgentSession, type ModelProvider } from "./types.js";

export type ProviderKind = "mock" | "openai" | "anthropic" | "gemini" | "copilot";

export interface CreateModelProviderOptions {
  env?: Record<string, string | undefined>;
  resilience?: ResilientProviderOptions | false;
  fetchImpl?: typeof fetch;
}

export function createModelProviderFromEnv(
  options: CreateModelProviderOptions = {}
): ModelProvider {
  const env = options.env ?? process.env;
  const kind = (env.LLM_PROVIDER ?? "mock").toLowerCase() as ProviderKind;

  let inner: ModelProvider;

  switch (kind) {
    case "mock":
      inner = new MockModelProvider();
      break;
    case "openai": {
      const apiKey = env.OPENAI_API_KEY;
      if (!apiKey) {
        throw new LLMError("OPENAI_API_KEY is required when LLM_PROVIDER=openai", "auth", {
          isRetryable: false,
        });
      }
      inner = new OpenAIProvider({
        apiKey,
        baseUrl: env.OPENAI_BASE_URL,
        defaultModel: env.OPENAI_MODEL,
        fetchImpl: options.fetchImpl,
      });
      break;
    }
    case "anthropic": {
      const apiKey = env.ANTHROPIC_API_KEY;
      if (!apiKey) {
        throw new LLMError("ANTHROPIC_API_KEY is required when LLM_PROVIDER=anthropic", "auth", {
          isRetryable: false,
        });
      }
      inner = new AnthropicProvider({
        apiKey,
        baseUrl: env.ANTHROPIC_BASE_URL,
        defaultModel: env.ANTHROPIC_MODEL,
        fetchImpl: options.fetchImpl,
      });
      break;
    }
    case "gemini": {
      const apiKey = env.GEMINI_API_KEY;
      if (!apiKey) {
        throw new LLMError("GEMINI_API_KEY is required when LLM_PROVIDER=gemini", "auth", {
          isRetryable: false,
        });
      }
      inner = new GeminiProvider({
        apiKey,
        baseUrl: env.GEMINI_BASE_URL,
        defaultModel: env.GEMINI_MODEL,
        fetchImpl: options.fetchImpl,
      });
      break;
    }
    case "copilot":
      throw new LLMError(
        'LLM_PROVIDER="copilot" uses CopilotSdkSession; call createAgentSessionFromEnv() instead.',
        "invalid_request",
        { isRetryable: false }
      );
    default:
      throw new LLMError(`Unsupported LLM_PROVIDER: "${kind}"`, "invalid_request", {
        isRetryable: false,
      });
  }

  if (kind === "mock" || options.resilience === false) {
    return inner;
  }

  return new ResilientModelProvider(inner, options.resilience);
}

export interface CreateAgentSessionOptions {
  env?: Record<string, string | undefined>;
  model?: string;
  systemPrompt?: string;
  tools: readonly AnyToolDefinition[];
  resilience?: ResilientProviderOptions | false;
  copilotConfig?: Omit<CopilotSdkSessionConfig, "model" | "tools" | "systemPrompt">;
  createHarnessSession: (provider: ModelProvider) => AgentSession;
}

export function createAgentSessionFromEnv(options: CreateAgentSessionOptions): AgentSession {
  const env = options.env ?? process.env;
  const kind = (env.LLM_PROVIDER ?? "mock").toLowerCase() as ProviderKind;

  if (kind === "copilot") {
    return new CopilotSdkSession({
      ...options.copilotConfig,
      model: options.model ?? env.COPILOT_MODEL,
      systemPrompt: options.systemPrompt,
      tools: options.tools,
    });
  }

  const provider = createModelProviderFromEnv({
    env,
    resilience: options.resilience,
  });
  return options.createHarnessSession(provider);
}
