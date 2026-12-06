import { describe, expect, it, vi } from "vitest";
import { MockModelProvider } from "../src/adapters/mock.js";
import { ResilientModelProvider } from "../src/resilience.js";
import { LLMError, type ModelEvent } from "../src/types.js";

async function collectEvents(iterable: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

describe("ResilientModelProvider", () => {
  it("exposes inner providerName and passes through successful stream and complete calls", async () => {
    const mock = new MockModelProvider([
      { chunks: ["hel", "lo"] },
      { chunks: ["wor", "ld"] },
    ]);
    const resilient = new ResilientModelProvider(mock);

    expect(resilient.providerName).toBe("mock");

    const events = await collectEvents(resilient.stream([{ role: "user", content: "a" }], []));
    expect(events.at(-1)).toMatchObject({ type: "done", content: "hello" });

    const deltas: string[] = [];
    const result = await resilient.complete([{ role: "user", content: "b" }], [], {
      onDelta: (d) => deltas.push(d),
    });
    expect(deltas).toEqual(["wor", "ld"]);
    expect(result.content).toBe("world");
    mock.assertAllConsumed();
  });

  it("retries retryable LLMError with exponential backoff and full jitter", async () => {
    const mock = new MockModelProvider([
      { error: new LLMError("503 down", "server_error", { statusCode: 503 }) },
      { error: new LLMError("429 limited", "rate_limit", { statusCode: 429 }) },
      { content: "recovered" },
    ]);

    const sleeps: number[] = [];
    const rngValues = [0.5, 0.8];
    let rngIdx = 0;

    const resilient = new ResilientModelProvider(mock, {
      maxRetries: 3,
      baseDelayMs: 200,
      maxDelayMs: 1000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      rng: () => rngValues[rngIdx++] ?? 0.5,
    });

    const result = await resilient.complete([{ role: "user", content: "retry me" }], []);
    expect(result.content).toBe("recovered");
    expect(mock.calls).toHaveLength(3);
    // attempt 0: cap = min(1000, 200 * 2^0) = 200, 0.5 * 200 = 100
    // attempt 1: cap = min(1000, 200 * 2^1) = 400, 0.8 * 400 = 320
    expect(sleeps).toEqual([100, 320]);
    mock.assertAllConsumed();
  });

  it("honors retryAfterMs when set on retryable LLMError", async () => {
    const mock = new MockModelProvider([
      { error: new LLMError("rate limited", "rate_limit", { statusCode: 429, retryAfterMs: 1500 }) },
      { content: "ok" },
    ]);

    const sleeps: number[] = [];
    const resilient = new ResilientModelProvider(mock, {
      maxRetries: 2,
      baseDelayMs: 250,
      maxDelayMs: 10_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      rng: () => 0.1,
    });

    const result = await resilient.complete([{ role: "user", content: "hi" }], []);
    expect(result.content).toBe("ok");
    expect(sleeps).toEqual([1500]);
    mock.assertAllConsumed();
  });

  it("caps exponential backoff at maxDelayMs", async () => {
    const mock = new MockModelProvider([
      { error: new LLMError("err 1", "server_error") },
      { error: new LLMError("err 2", "server_error") },
      { error: new LLMError("err 3", "server_error") },
      { content: "ok" },
    ]);

    const sleeps: number[] = [];
    const resilient = new ResilientModelProvider(mock, {
      maxRetries: 3,
      baseDelayMs: 400,
      maxDelayMs: 500,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      rng: () => 0.5,
    });

    const result = await resilient.complete([{ role: "user", content: "cap" }], []);
    expect(result.content).toBe("ok");
    // attempt 0: min(500, 400) = 400 -> 200
    // attempt 1: min(500, 800) = 500 -> 250
    // attempt 2: min(500, 1600) = 500 -> 250
    expect(sleeps).toEqual([200, 250, 250]);
  });

  it("NEVER retries non-retryable errors like context_overflow (400) or auth (401)", async () => {
    const mock = new MockModelProvider([
      { error: new LLMError("context too long", "context_overflow", { statusCode: 400 }) },
      { error: new LLMError("bad api key", "auth", { statusCode: 401 }) },
    ]);

    const sleeps: number[] = [];
    const resilient = new ResilientModelProvider(mock, {
      maxRetries: 3,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await expect(
      resilient.complete([{ role: "user", content: "huge" }], [])
    ).rejects.toMatchObject({ code: "context_overflow", isRetryable: false });

    await expect(
      resilient.complete([{ role: "user", content: "unauth" }], [])
    ).rejects.toMatchObject({ code: "auth", isRetryable: false });

    expect(mock.calls).toHaveLength(2);
    expect(sleeps).toEqual([]);
  });

  it("aborts stalled streams after stallTimeoutMs, throws retryable timeout LLMError, and retries", async () => {
    vi.useFakeTimers();
    try {
      const mock = new MockModelProvider([
        { chunks: ["a", "b"], stallAfterChunks: 0 },
        { content: "recovered after stall" },
      ]);
      const sleeps: number[] = [];
      const resilient = new ResilientModelProvider(mock, {
        stallTimeoutMs: 500,
        maxRetries: 1,
        baseDelayMs: 100,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        rng: () => 0.5,
      });

      const promise = resilient.complete([{ role: "user", content: "stall once" }], []);
      await vi.advanceTimersByTimeAsync(500);
      const result = await promise;

      expect(result.content).toBe("recovered after stall");
      expect(mock.calls).toHaveLength(2);
      expect(sleeps).toEqual([50]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws LLMError('Stream stalled', 'timeout', { isRetryable: true }) when stall retries exhaust", async () => {
    vi.useFakeTimers();
    try {
      const mock = new MockModelProvider([
        { chunks: ["x", "y"], stallAfterChunks: 1 },
      ]);
      const resilient = new ResilientModelProvider(mock, {
        stallTimeoutMs: 300,
        maxRetries: 0,
      });

      const promise = resilient.complete([{ role: "user", content: "stall" }], []);
      const assertion = expect(promise).rejects.toMatchObject({
        name: "LLMError",
        message: "Stream stalled",
        code: "timeout",
        isRetryable: true,
      });
      await vi.advanceTimersByTimeAsync(300);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the stall watchdog timer on every yielded ModelEvent", async () => {
    vi.useFakeTimers();
    try {
      const mock = new MockModelProvider([
        { chunks: ["c1", "c2", "c3", "c4"], delayPerChunkMs: 200 },
      ]);
      const resilient = new ResilientModelProvider(mock, {
        stallTimeoutMs: 350, // total stream is 800ms > 350ms, but each chunk is 200ms < 350ms
        maxRetries: 0,
      });

      const promise = resilient.complete([{ role: "user", content: "steady" }], []);
      await vi.advanceTimersByTimeAsync(800);
      const result = await promise;

      expect(result.content).toBe("c1c2c3c4");
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens circuit breaker after failureThreshold consecutive failures, transitions to half-open after cooldownMs, and closes on success", async () => {
    let currentTime = 1_000;
    const mock = new MockModelProvider([
      { error: new LLMError("fail 1", "server_error") },
      { error: new LLMError("fail 2", "server_error") },
      { error: new LLMError("fail 3", "server_error") },
      { content: "probe success" },
      { content: "normal call" },
    ]);

    const resilient = new ResilientModelProvider(mock, {
      maxRetries: 0,
      failureThreshold: 3,
      cooldownMs: 30_000,
      now: () => currentTime,
    });

    // 3 consecutive failures -> opens circuit
    for (let i = 0; i < 3; i++) {
      await expect(
        resilient.complete([{ role: "user", content: `req ${i}` }], [])
      ).rejects.toThrow(LLMError);
    }
    expect(mock.calls).toHaveLength(3);

    // While open (before cooldown), fast-fails without hitting inner provider
    currentTime += 10_000;
    await expect(
      resilient.complete([{ role: "user", content: "blocked" }], [])
    ).rejects.toMatchObject({
      name: "LLMError",
      message: "Circuit breaker is open",
      code: "server_error",
      isRetryable: false,
    });
    expect(mock.calls).toHaveLength(3);

    // After cooldownMs -> half-open -> probe succeeds -> closed
    currentTime += 20_000;
    const probeResult = await resilient.complete([{ role: "user", content: "probe" }], []);
    expect(probeResult.content).toBe("probe success");
    expect(mock.calls).toHaveLength(4);

    // Subsequent call works normally in closed state
    const normalResult = await resilient.complete([{ role: "user", content: "normal" }], []);
    expect(normalResult.content).toBe("normal call");
    expect(mock.calls).toHaveLength(5);
    mock.assertAllConsumed();
  });

  it("transitions half-open back to open on probe failure", async () => {
    let currentTime = 10_000;
    const mock = new MockModelProvider([
      { error: new LLMError("fail 1", "server_error") },
      { error: new LLMError("fail 2", "server_error") },
      { error: new LLMError("probe fail", "server_error") },
      { content: "later success" },
    ]);

    const resilient = new ResilientModelProvider(mock, {
      maxRetries: 0,
      failureThreshold: 2,
      cooldownMs: 5_000,
      now: () => currentTime,
    });

    await expect(resilient.complete([{ role: "user", content: "1" }], [])).rejects.toThrow();
    await expect(resilient.complete([{ role: "user", content: "2" }], [])).rejects.toThrow();

    // Advance past cooldown -> half-open -> probe fails -> back to open
    currentTime += 5_000;
    await expect(resilient.complete([{ role: "user", content: "probe" }], [])).rejects.toThrow(
      "probe fail"
    );
    expect(mock.calls).toHaveLength(3);

    // Immediately after failed probe, circuit is open again
    currentTime += 1_000;
    await expect(
      resilient.complete([{ role: "user", content: "blocked again" }], [])
    ).rejects.toMatchObject({
      message: "Circuit breaker is open",
      code: "server_error",
      isRetryable: false,
    });
    expect(mock.calls).toHaveLength(3);

    // Advance full cooldown from the re-open time -> half-open -> succeeds
    currentTime += 4_000;
    const res = await resilient.complete([{ role: "user", content: "recover" }], []);
    expect(res.content).toBe("later success");
    mock.assertAllConsumed();
  });

  it("does not retry or trip circuit breaker when caller aborts via AbortSignal", async () => {
    const controller = new AbortController();
    controller.abort(new Error("user cancelled"));

    const mock = new MockModelProvider([{ content: "never reached" }]);
    const sleeps: number[] = [];
    const resilient = new ResilientModelProvider(mock, {
      maxRetries: 3,
      failureThreshold: 1,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await expect(
      resilient.complete([{ role: "user", content: "aborted" }], [], {
        signal: controller.signal,
      })
    ).rejects.toThrow(/user cancelled|aborted/i);

    expect(sleeps).toEqual([]);
    // Circuit should still be closed, so next non-aborted request succeeds
    const res = await resilient.complete([{ role: "user", content: "ok" }], []);
    expect(res.content).toBe("never reached");
  });
});
