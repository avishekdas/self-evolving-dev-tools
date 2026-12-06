import type { AnyToolDefinition } from "./tool.js";
import {
  LLMError,
  type CompletionOptions,
  type CompletionResult,
  type Message,
  type ModelEvent,
  type ModelProvider,
} from "./types.js";

export type CircuitState = "closed" | "open" | "half-open";

export interface ResilientProviderOptions {
  stallTimeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  failureThreshold?: number;
  cooldownMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  rng?: () => number;
  now?: () => number;
}

const DEFAULT_STALL_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 250;
const DEFAULT_MAX_DELAY_MS = 10_000;
const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 30_000;

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error(
    typeof signal.reason === "string" ? signal.reason : "The operation was aborted"
  );
  err.name = "AbortError";
  return err;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class ResilientModelProvider implements ModelProvider {
  public readonly providerName: string;

  private readonly inner: ModelProvider;
  private readonly stallTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly rng: () => number;
  private readonly now: () => number;

  private circuitState: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAt: number | null = null;

  constructor(inner: ModelProvider, options?: ResilientProviderOptions) {
    this.inner = inner;
    this.providerName = inner.providerName;
    this.stallTimeoutMs = options?.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.baseDelayMs = options?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = options?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.failureThreshold = options?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.cooldownMs = options?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.sleep = options?.sleep ?? defaultSleep;
    this.rng = options?.rng ?? Math.random;
    this.now = options?.now ?? Date.now;
  }

  public getCircuitState(): CircuitState {
    if (
      this.circuitState === "open" &&
      this.openedAt !== null &&
      this.now() - this.openedAt >= this.cooldownMs
    ) {
      return "half-open";
    }
    return this.circuitState;
  }

  private checkCircuitBeforeCall(): void {
    if (this.circuitState === "open") {
      if (this.openedAt !== null && this.now() - this.openedAt >= this.cooldownMs) {
        this.circuitState = "half-open";
        return;
      }
      throw new LLMError("Circuit breaker is open", "server_error", { isRetryable: false });
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.circuitState = "closed";
  }

  private recordFailure(): void {
    this.consecutiveFailures += 1;
    if (this.circuitState === "half-open" || this.consecutiveFailures >= this.failureThreshold) {
      this.circuitState = "open";
      this.openedAt = this.now();
    }
  }

  private computeBackoffMs(attempt: number, error: LLMError): number {
    if (error.retryAfterMs !== undefined && error.retryAfterMs >= 0) {
      return error.retryAfterMs;
    }
    const cap = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** attempt);
    return Math.floor(this.rng() * cap);
  }

  private async *streamAttempt(
    messages: readonly Message[],
    tools: readonly AnyToolDefinition[],
    options?: CompletionOptions
  ): AsyncIterable<ModelEvent> {
    const callerSignal = options?.signal;
    if (callerSignal?.aborted) {
      throw createAbortError(callerSignal);
    }

    const attemptController = new AbortController();
    const onCallerAbort = () => {
      attemptController.abort(callerSignal?.reason);
    };
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    const attemptOptions: CompletionOptions = {
      ...options,
      signal: attemptController.signal,
    };

    const iterable = this.inner.stream(messages, tools, attemptOptions);
    const iterator = iterable[Symbol.asyncIterator]();
    let completed = false;

    try {
      while (true) {
        const stallError = new LLMError("Stream stalled", "timeout", { isRetryable: true });
        let timer: ReturnType<typeof setTimeout> | undefined;

        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            attemptController.abort(stallError);
            reject(stallError);
          }, this.stallTimeoutMs);
        });

        let step: IteratorResult<ModelEvent>;
        try {
          step = await Promise.race([iterator.next(), timeoutPromise]);
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        }

        if (step.done) {
          completed = true;
          break;
        }
        yield step.value;
      }
    } finally {
      callerSignal?.removeEventListener("abort", onCallerAbort);
      if (!completed && typeof iterator.return === "function") {
        void Promise.resolve(iterator.return()).catch(() => {});
      }
    }
  }

  public async *stream(
    messages: readonly Message[],
    tools: readonly AnyToolDefinition[],
    options?: CompletionOptions
  ): AsyncIterable<ModelEvent> {
    const callerSignal = options?.signal;
    if (callerSignal?.aborted) {
      throw createAbortError(callerSignal);
    }

    this.checkCircuitBeforeCall();

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        yield* this.streamAttempt(messages, tools, options);
        this.recordSuccess();
        return;
      } catch (err) {
        if (callerSignal?.aborted) {
          throw err;
        }

        const isRetryable = err instanceof LLMError && err.isRetryable === true;
        if (isRetryable && attempt < this.maxRetries) {
          const delayMs = this.computeBackoffMs(attempt, err);
          await this.sleep(delayMs, callerSignal);
          if (callerSignal?.aborted) {
            throw createAbortError(callerSignal);
          }
          continue;
        }

        this.recordFailure();
        throw err;
      }
    }
  }

  public async complete(
    messages: readonly Message[],
    tools: readonly AnyToolDefinition[],
    options?: CompletionOptions
  ): Promise<CompletionResult> {
    let result: CompletionResult | undefined;

    for await (const event of this.stream(messages, tools, options)) {
      if (event.type === "delta") {
        options?.onDelta?.(event.text);
      } else if (event.type === "done") {
        result = {
          content: event.content,
          toolCalls: event.toolCalls,
          usage: event.usage,
        };
      }
    }

    if (!result) {
      throw new Error("ResilientModelProvider: stream ended without a done event");
    }

    return result;
  }
}
