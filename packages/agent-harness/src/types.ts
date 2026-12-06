import type {
  AgentSession,
  AnyToolDefinition,
  Message,
  ModelProvider,
} from "@self-evolving/core";

export type CompactionMode = "none" | "naive" | "summarize";

export interface CompactionResult {
  messages: Message[];
  compacted: boolean;
  beforeTokens: number;
  afterTokens: number;
  strategy: string;
}

export interface CompactionStrategy {
  readonly name: string;
  compact(
    messages: readonly Message[],
    context: {
      provider: ModelProvider;
      maxContextTokens: number;
      model?: string;
      signal?: AbortSignal;
    }
  ): Promise<CompactionResult>;
}

export interface AgentOptions {
  provider: ModelProvider;
  tools?: readonly AnyToolDefinition[];
  systemPrompt?: string;
  model?: string;
  maxToolIterations?: number;
  maxContextTokens?: number;
  compaction?: CompactionStrategy;
}

export interface SubagentSessionConfig {
  tools: readonly AnyToolDefinition[];
  systemPrompt: string;
  model?: string;
  depth: number;
}

export type SessionFactory = (config: SubagentSessionConfig) => AgentSession;
