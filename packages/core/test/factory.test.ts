import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createAgentSessionFromEnv, createModelProviderFromEnv } from "../src/factory.js";
import { LLMError } from "../src/types.js";

describe("createModelProviderFromEnv & createAgentSessionFromEnv", () => {
  it("defaults to mock provider when LLM_PROVIDER is unset or mock", () => {
    const provider = createModelProviderFromEnv({ env: {} });
    expect(provider.providerName).toBe("mock");
  });

  it("constructs openai, anthropic, and gemini providers wrapped with resilience when keys are provided", () => {
    const openai = createModelProviderFromEnv({
      env: { LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk-test" },
    });
    expect(openai.providerName).toBe("openai");

    const anthropic = createModelProviderFromEnv({
      env: { LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "ant-test" },
    });
    expect(anthropic.providerName).toBe("anthropic");

    const gemini = createModelProviderFromEnv({
      env: { LLM_PROVIDER: "gemini", GEMINI_API_KEY: "gem-test" },
    });
    expect(gemini.providerName).toBe("gemini");
  });

  it("throws non-retryable auth LLMError when required API key is missing", () => {
    expect(() =>
      createModelProviderFromEnv({ env: { LLM_PROVIDER: "openai" } })
    ).toThrow(LLMError);
  });

  it("creates CopilotSdkSession when LLM_PROVIDER=copilot and delegates to createHarnessSession otherwise", () => {
    const copilotSession = createAgentSessionFromEnv({
      env: { LLM_PROVIDER: "copilot" },
      tools: [],
      createHarnessSession: () => {
        throw new Error("should not be called for copilot");
      },
    });
    expect(copilotSession).toBeDefined();

    let calledWithProvider = "";
    const harnessSession = createAgentSessionFromEnv({
      env: { LLM_PROVIDER: "mock" },
      tools: [],
      createHarnessSession: (provider) => {
        calledWithProvider = provider.providerName;
        return {
          async *send() {
            yield { type: "done", content: "ok" };
          },
          abort() {},
          getHistory: () => [],
        };
      },
    });
    expect(calledWithProvider).toBe("mock");
    expect(harnessSession).toBeDefined();
  });

  it("keeps @self-evolving/core/protocol 100% browser-safe with zero node: imports", async () => {
    const protocolSrc = await fs.readFile(
      path.resolve(import.meta.dirname, "../src/protocol/index.ts"),
      "utf8"
    );
    expect(protocolSrc).not.toMatch(/from\s+["']node:/);
  });
});
