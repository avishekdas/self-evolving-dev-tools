import type {
  AgentEvent,
  AgentSession,
  AnyToolDefinition,
  Message,
  ModelProvider,
  TokenUsage,
  ToolCall,
} from "@self-evolving/core";
import type { AgentOptions, CompactionStrategy } from "./types.js";

const DEFAULT_SYSTEM_PROMPT = "do good please";
const DEFAULT_MAX_TOOL_ITERATIONS = 20;
const MAX_ITERATIONS_MESSAGE = "Stopped: maximum tool-calling iterations reached.";

interface ToolExecutionOutcome {
  call: ToolCall;
  result: string;
  isError: boolean;
}

export class Agent implements AgentSession {
  private readonly provider: ModelProvider;
  private readonly tools: readonly AnyToolDefinition[];
  private readonly toolsByName: ReadonlyMap<string, AnyToolDefinition>;
  private readonly model?: string;
  private readonly maxToolIterations: number;
  private readonly maxContextTokens?: number;
  private readonly compaction?: CompactionStrategy;

  private messages: Message[];
  private activeAbortController: AbortController | null = null;

  constructor(options: AgentOptions) {
    this.provider = options.provider;
    this.tools = options.tools ? [...options.tools] : [];
    this.toolsByName = new Map(this.tools.map((tool) => [tool.name, tool]));
    this.model = options.model;
    this.maxToolIterations = options.maxToolIterations ?? DEFAULT_MAX_TOOL_ITERATIONS;
    this.maxContextTokens = options.maxContextTokens;
    this.compaction = options.compaction;

    const systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.messages = [{ role: "system", content: systemPrompt }];
  }

  public getHistory(): readonly Message[] {
    return this.messages.map((msg) => structuredClone(msg));
  }

  public abort(): void {
    this.activeAbortController?.abort();
  }

  public async runTurn(userInput: string): Promise<string> {
    let finalContent = "";
    for await (const event of this.send(userInput)) {
      if (event.type === "done") {
        finalContent = event.content;
      }
    }
    return finalContent;
  }

  public async *send(
    userInput: string,
    options?: { signal?: AbortSignal }
  ): AsyncIterable<AgentEvent> {
    const controller = new AbortController();
    this.activeAbortController = controller;

    const externalSignal = options?.signal;
    const onExternalAbort = () => {
      controller.abort(externalSignal?.reason);
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    try {
      const signal = controller.signal;
      this.messages.push({ role: "user", content: userInput });

      for (let iteration = 0; iteration < this.maxToolIterations; iteration++) {
        if (this.compaction && this.maxContextTokens !== undefined) {
          const compactResult = await this.compaction.compact(this.messages, {
            provider: this.provider,
            maxContextTokens: this.maxContextTokens,
            model: this.model,
            signal,
          });
          if (compactResult.compacted) {
            this.messages = [...compactResult.messages];
            yield {
              type: "compaction",
              beforeTokens: compactResult.beforeTokens,
              afterTokens: compactResult.afterTokens,
              strategy: compactResult.strategy,
            };
          }
        }

        let streamedText = "";
        const streamedToolCalls: ToolCall[] = [];
        let finalContent: string | undefined;
        let finalToolCalls: ToolCall[] | undefined;
        let finalUsage: TokenUsage | undefined;

        for await (const event of this.provider.stream(this.messages, this.tools, {
          model: this.model,
          signal,
        })) {
          if (event.type === "delta") {
            streamedText += event.text;
            yield { type: "delta", text: event.text };
          } else if (event.type === "tool_call") {
            streamedToolCalls.push(event.call);
          } else if (event.type === "done") {
            finalContent = event.content;
            finalToolCalls = event.toolCalls;
            finalUsage = event.usage;
          }
        }

        const content = finalContent ?? streamedText;
        const toolCalls = finalToolCalls ?? streamedToolCalls;

        const assistantMessage: Message =
          toolCalls.length > 0
            ? { role: "assistant", content, toolCalls }
            : { role: "assistant", content };
        this.messages.push(assistantMessage);

        if (toolCalls.length === 0) {
          yield {
            type: "done",
            content,
            usage: finalUsage,
          };
          return;
        }

        for (const call of toolCalls) {
          yield { type: "tool_start", call };
        }

        const outcomes = await this.executeToolCalls(toolCalls);

        for (const outcome of outcomes) {
          yield {
            type: "tool_end",
            call: outcome.call,
            result: outcome.result,
            isError: outcome.isError,
          };
          this.messages.push({
            role: "tool",
            toolCallId: outcome.call.id,
            content: outcome.result,
          });
        }
      }

      yield {
        type: "done",
        content: MAX_ITERATIONS_MESSAGE,
      };
    } finally {
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
      }
    }
  }

  private async executeToolCalls(toolCalls: readonly ToolCall[]): Promise<ToolExecutionOutcome[]> {
    const outcomes = new Array<ToolExecutionOutcome>(toolCalls.length);
    const concurrentEntries: Array<{ index: number; call: ToolCall }> = [];
    const sequentialEntries: Array<{ index: number; call: ToolCall }> = [];

    for (let i = 0; i < toolCalls.length; i++) {
      const call = toolCalls[i]!;
      const tool = this.toolsByName.get(call.name);
      if (tool?.capability === "workspace-write") {
        sequentialEntries.push({ index: i, call });
      } else {
        concurrentEntries.push({ index: i, call });
      }
    }

    if (concurrentEntries.length > 0) {
      await Promise.all(
        concurrentEntries.map(async ({ index, call }) => {
          outcomes[index] = await this.executeSingleToolCall(call);
        })
      );
    }

    for (const { index, call } of sequentialEntries) {
      outcomes[index] = await this.executeSingleToolCall(call);
    }

    return outcomes;
  }

  private async executeSingleToolCall(call: ToolCall): Promise<ToolExecutionOutcome> {
    const tool = this.toolsByName.get(call.name);
    if (!tool) {
      return {
        call,
        result: `Error: Unknown tool "${call.name}"`,
        isError: true,
      };
    }

    try {
      const result = await tool.executeRaw(call.arguments);
      return {
        call,
        result,
        isError: false,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        call,
        result: `Error executing tool "${call.name}": ${message}`,
        isError: true,
      };
    }
  }
}

export const HarnessSession = Agent;
export type HarnessSession = Agent;
