import type { AnyToolDefinition } from "../tool.js";
import {
  LLMError,
  type AgentEvent,
  type AgentSession,
  type Message,
} from "../types.js";

export interface CopilotSdkEvent {
  type: string;
  data?: Record<string, unknown>;
}

export interface CopilotSessionLike {
  on?(handler: (event: CopilotSdkEvent) => void): (() => void) | void;
  send?(payload: { prompt: string }): Promise<unknown>;
  sendAndWait?(payload: { prompt: string }): Promise<unknown>;
  abort?(): Promise<void> | void;
  destroy?(): Promise<void> | void;
}

export interface CopilotClientLike {
  start?(): Promise<void>;
  stop?(): Promise<void>;
  createSession(config: {
    model?: string;
    tools?: unknown[];
    systemMessage?: { content: string };
  }): Promise<CopilotSessionLike>;
}

export interface CopilotSdkModule {
  CopilotClient: new (options?: Record<string, unknown>) => CopilotClientLike;
  defineTool: (
    name: string,
    spec: {
      description: string;
      parameters: unknown;
      handler: (args: unknown) => Promise<string> | string;
    }
  ) => unknown;
}

export interface CopilotSdkSessionConfig {
  model?: string;
  tools?: readonly AnyToolDefinition[];
  systemPrompt?: string;
  clientOptions?: Record<string, unknown>;
  importSdk?: () => Promise<CopilotSdkModule>;
}

async function defaultImportSdk(): Promise<CopilotSdkModule> {
  const pkgName = "@github/copilot-sdk";
  return (await import(pkgName)) as unknown as CopilotSdkModule;
}

function extractTextFromEvent(data: Record<string, unknown> | undefined): string | undefined {
  if (!data) return undefined;
  for (const key of ["deltaContent", "content", "text"]) {
    const val = data[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  return undefined;
}

export class CopilotSdkSession implements AgentSession {
  private readonly config: CopilotSdkSessionConfig;
  private readonly importSdk: () => Promise<CopilotSdkModule>;
  private readonly history: Message[] = [];
  private client: CopilotClientLike | undefined;
  private session: CopilotSessionLike | undefined;
  private activeAbortNotify: (() => void) | undefined;

  constructor(config: CopilotSdkSessionConfig = {}) {
    this.config = config;
    this.importSdk = config.importSdk ?? defaultImportSdk;
  }

  private async ensureSession(): Promise<CopilotSessionLike> {
    if (this.session) {
      return this.session;
    }

    let sdk: CopilotSdkModule;
    try {
      sdk = await this.importSdk();
    } catch (err) {
      throw new LLMError(
        "CopilotSdkSession requires the optional peer dependency @github/copilot-sdk. Please install @github/copilot-sdk to use this adapter.",
        "invalid_request",
        { isRetryable: false, cause: err }
      );
    }

    const client = new sdk.CopilotClient(this.config.clientOptions);
    await client.start?.();

    const mappedTools = (this.config.tools ?? []).map((t) =>
      sdk.defineTool(t.name, {
        description: t.description,
        parameters: t.schema,
        handler: (args: unknown) => t.executeRaw(args),
      })
    );

    const session = await client.createSession({
      model: this.config.model,
      tools: mappedTools,
      systemMessage: this.config.systemPrompt
        ? { content: this.config.systemPrompt }
        : undefined,
    });

    this.client = client;
    this.session = session;
    return session;
  }

  public async *send(
    userInput: string,
    options?: { signal?: AbortSignal }
  ): AsyncIterable<AgentEvent> {
    const session = await this.ensureSession();
    this.history.push({ role: "user", content: userInput });

    const queue: AgentEvent[] = [];
    let notify: (() => void) | undefined;
    let finished = false;
    let streamError: unknown;
    let content = "";
    let sawDelta = false;

    const wake = () => {
      if (notify) {
        const fn = notify;
        notify = undefined;
        fn();
      }
    };

    const finish = () => {
      finished = true;
      wake();
    };

    this.activeAbortNotify = finish;

    const onAbortSignal = () => {
      this.abort();
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        this.abort();
      } else {
        options.signal.addEventListener("abort", onAbortSignal, { once: true });
      }
    }

    const unsubscribe = session.on?.((event: CopilotSdkEvent) => {
      if (event.type === "assistant.message_delta") {
        const text = extractTextFromEvent(event.data);
        if (text) {
          sawDelta = true;
          content += text;
          queue.push({ type: "delta", text });
          wake();
        }
      } else if (event.type === "assistant.message") {
        const text = extractTextFromEvent(event.data);
        if (text && !sawDelta) {
          content = text;
          queue.push({ type: "delta", text });
          wake();
        }
      } else if (event.type === "session.idle" || event.type === "done") {
        finish();
      } else if (event.type === "session.error") {
        const msg =
          typeof event.data?.message === "string"
            ? event.data.message
            : "Copilot SDK session error";
        streamError = new LLMError(msg, "server_error", { isRetryable: true });
        finish();
      }
    });

    try {
      const sendPromise = session.send
        ? session.send({ prompt: userInput })
        : session.sendAndWait
          ? session.sendAndWait({ prompt: userInput })
          : Promise.resolve(undefined);

      sendPromise
        .then((res) => {
          if (!session.on) {
            if (res && typeof res === "object") {
              const record = res as Record<string, unknown>;
              const nested =
                record.data && typeof record.data === "object"
                  ? (record.data as Record<string, unknown>)
                  : record;
              const text = extractTextFromEvent(nested);
              if (text && !sawDelta) {
                content = text;
                queue.push({ type: "delta", text });
              }
            }
            finish();
          }
        })
        .catch((err) => {
          streamError = err;
          finish();
        });

      while (!finished || queue.length > 0) {
        if (queue.length > 0) {
          const ev = queue.shift();
          if (ev) yield ev;
          continue;
        }
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }

      if (streamError) {
        throw streamError;
      }

      this.history.push({ role: "assistant", content });
      yield { type: "done", content };
    } finally {
      if (typeof unsubscribe === "function") {
        unsubscribe();
      }
      if (options?.signal) {
        options.signal.removeEventListener("abort", onAbortSignal);
      }
      if (this.activeAbortNotify === finish) {
        this.activeAbortNotify = undefined;
      }
    }
  }

  public abort(): void {
    void this.session?.abort?.();
    this.activeAbortNotify?.();
  }

  public getHistory(): readonly Message[] {
    return [...this.history];
  }

  public async close(): Promise<void> {
    const session = this.session;
    const client = this.client;
    this.session = undefined;
    this.client = undefined;
    await session?.destroy?.();
    await client?.stop?.();
  }
}
