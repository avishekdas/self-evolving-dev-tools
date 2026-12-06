import type {
  SequencedSessionEvent,
  SessionSnapshot,
} from "@self-evolving/pr-assistant-shared";
import type { SessionEventBus, SessionStore } from "../types.js";

export type ReplayMode = "delta" | "snapshot";

export type ReplayDelivery =
  | {
      type: "snapshot";
      serverBootId: string;
      sessionId: string;
      snapshot: SessionSnapshot;
      snapshotSeq: number;
      minRetainedSeq: number;
    }
  | {
      type: "delta_start";
      serverBootId: string;
      sessionId: string;
      fromSeq: number;
      snapshotSeq: number;
      minRetainedSeq: number;
    }
  | {
      type: "event";
      serverBootId: string;
      sessionId: string;
      event: SequencedSessionEvent;
      replayed: boolean;
    };

export interface SubscribeWithReplayOptions {
  sessionId: string;
  store: SessionStore;
  bus: SessionEventBus;
  lastSeenSeq?: number;
  lastBootId?: string;
  onDelivery: (msg: ReplayDelivery) => void;
  /**
   * Optional test seam invoked immediately after attaching the live bus
   * subscription and before reading the store snapshot, allowing deterministic
   * verification of concurrent publish interleavings.
   */
  afterSubscribeBeforeRead?: () => void;
}

export type BoundSubscribeWithReplayOptions = Omit<
  SubscribeWithReplayOptions,
  "store" | "bus"
>;

export interface ReplaySubscription {
  unsubscribe: () => void;
  mode: ReplayMode;
  snapshotSeq: number;
  minRetainedSeq: number;
  replayedCount: number;
}

export class SessionNotFoundError extends Error {
  readonly code = "SESSION_NOT_FOUND" as const;
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Unknown session: ${sessionId}`);
    this.name = "SessionNotFoundError";
    this.sessionId = sessionId;
  }
}

/**
 * Buffered-subscribe-then-replay handshake (DS-1).
 *
 * 1. Attaches a live bus subscription in buffering mode.
 * 2. Reads an atomic snapshot + (snapshotSeq, minRetainedSeq) from the store.
 * 3. Decides delta vs snapshot mode based on bootId, retention window, and seq.
 * 4. Delivers either (delta_start + missed events) or (snapshot), then drains
 *    buffered live events strictly above the high-water seq with zero duplicates.
 * 5. Switches to immediate live delivery guarded by monotonic seq filtering.
 */
export function subscribeWithReplay(
  options: SubscribeWithReplayOptions
): ReplaySubscription {
  const {
    sessionId,
    store,
    bus,
    lastSeenSeq,
    lastBootId,
    onDelivery,
    afterSubscribeBeforeRead,
  } = options;

  let buffering = true;
  let unsubscribed = false;
  let lastDeliveredSeq = -1;
  const buffer: SequencedSessionEvent[] = [];

  const busUnsubscribe = bus.subscribe(sessionId, (sequenced) => {
    if (unsubscribed) {
      return;
    }
    if (buffering) {
      buffer.push(sequenced);
      return;
    }
    if (sequenced.seq > lastDeliveredSeq) {
      lastDeliveredSeq = sequenced.seq;
      onDelivery({
        type: "event",
        serverBootId: bus.serverBootId,
        sessionId,
        event: sequenced,
        replayed: false,
      });
    }
  });

  const unsubscribe = () => {
    if (unsubscribed) {
      return;
    }
    unsubscribed = true;
    busUnsubscribe();
  };

  try {
    afterSubscribeBeforeRead?.();

    const snap = store.getSnapshot(sessionId);
    if (!snap) {
      unsubscribe();
      throw new SessionNotFoundError(sessionId);
    }

    const canDelta =
      lastSeenSeq !== undefined &&
      Number.isInteger(lastSeenSeq) &&
      lastSeenSeq >= 0 &&
      lastSeenSeq <= snap.snapshotSeq &&
      (lastBootId === undefined || lastBootId === bus.serverBootId) &&
      (snap.minRetainedSeq === 0 || lastSeenSeq + 1 >= snap.minRetainedSeq);

    const mode: ReplayMode = canDelta ? "delta" : "snapshot";
    let replayedCount = 0;

    if (mode === "delta" && lastSeenSeq !== undefined) {
      const missed = store.getEventsSince(sessionId, lastSeenSeq);
      lastDeliveredSeq = lastSeenSeq;

      if (!unsubscribed) {
        onDelivery({
          type: "delta_start",
          serverBootId: bus.serverBootId,
          sessionId,
          fromSeq: lastSeenSeq,
          snapshotSeq: snap.snapshotSeq,
          minRetainedSeq: snap.minRetainedSeq,
        });
      }

      for (const ev of missed) {
        if (unsubscribed) {
          break;
        }
        if (ev.seq > lastDeliveredSeq) {
          lastDeliveredSeq = ev.seq;
          replayedCount += 1;
          onDelivery({
            type: "event",
            serverBootId: bus.serverBootId,
            sessionId,
            event: ev,
            replayed: true,
          });
        }
      }
    } else {
      lastDeliveredSeq = snap.snapshotSeq;
      if (!unsubscribed) {
        onDelivery({
          type: "snapshot",
          serverBootId: bus.serverBootId,
          sessionId,
          snapshot: snap.snapshot,
          snapshotSeq: snap.snapshotSeq,
          minRetainedSeq: snap.minRetainedSeq,
        });
      }
    }

    // Drain buffered events (including any published re-entrantly during onDelivery)
    // strictly above lastDeliveredSeq in ascending seq order.
    while (!unsubscribed && buffer.length > 0) {
      const batch = buffer.splice(0, buffer.length);
      batch.sort((a, b) => a.seq - b.seq);
      for (const ev of batch) {
        if (unsubscribed) {
          break;
        }
        if (ev.seq > lastDeliveredSeq) {
          lastDeliveredSeq = ev.seq;
          onDelivery({
            type: "event",
            serverBootId: bus.serverBootId,
            sessionId,
            event: ev,
            replayed: false,
          });
        }
      }
    }

    buffering = false;

    return {
      unsubscribe,
      mode,
      snapshotSeq: snap.snapshotSeq,
      minRetainedSeq: snap.minRetainedSeq,
      replayedCount,
    };
  } catch (err) {
    unsubscribe();
    throw err;
  }
}

export interface ReplayControllerDeps {
  store: SessionStore;
  bus: SessionEventBus;
}

export class ReplayController {
  private readonly defaultDeps?: ReplayControllerDeps;

  constructor(deps?: ReplayControllerDeps) {
    this.defaultDeps = deps;
  }

  subscribeWithReplay(
    options: SubscribeWithReplayOptions | BoundSubscribeWithReplayOptions
  ): ReplaySubscription {
    const store =
      "store" in options ? options.store : this.defaultDeps?.store;
    const bus = "bus" in options ? options.bus : this.defaultDeps?.bus;

    if (!store || !bus) {
      throw new Error(
        "ReplayController.subscribeWithReplay requires store and bus (via constructor or options)"
      );
    }

    return subscribeWithReplay({
      ...options,
      store,
      bus,
    });
  }
}
