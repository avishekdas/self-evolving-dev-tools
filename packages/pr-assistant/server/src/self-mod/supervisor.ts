import { spawn } from "node:child_process";
import type { SelfModStatus } from "@self-evolving/pr-assistant-shared";

export interface ProcessSpawnSpec {
  scriptPath: string;
  args?: string[];
  env: Record<string, string>;
  cwd?: string;
}

export interface ProcessExitInfo {
  code: number | null;
  signal: string | null;
}

export interface ManagedProcess {
  pid?: number;
  exitPromise: Promise<ProcessExitInfo>;
  kill(signal?: NodeJS.Signals): void;
  send?(msg: unknown): void;
}

export interface ProcessLauncher {
  spawn(spec: ProcessSpawnSpec): ManagedProcess;
}

/**
 * Production launcher backed by Node's `child_process.spawn` with `shell: false`.
 */
export class NodeChildProcessLauncher implements ProcessLauncher {
  spawn(spec: ProcessSpawnSpec): ManagedProcess {
    const child = spawn(process.execPath, [spec.scriptPath, ...(spec.args ?? [])], {
      cwd: spec.cwd,
      env: spec.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    // Drain stdio pipes so the child never blocks on a full pipe buffer
    child.stdout?.resume();
    child.stderr?.resume();

    const exitPromise = new Promise<ProcessExitInfo>((resolve) => {
      let settled = false;
      const finish = (info: ProcessExitInfo) => {
        if (!settled) {
          settled = true;
          resolve(info);
        }
      };

      child.once("exit", (code, signal) => {
        finish({ code, signal });
      });
      child.once("error", () => {
        finish({ code: 1, signal: null });
      });
    });

    return {
      pid: child.pid,
      exitPromise,
      kill(signal: NodeJS.Signals = "SIGTERM") {
        if (!child.killed) {
          child.kill(signal);
        }
      },
      send:
        typeof child.send === "function"
          ? (msg: unknown) => {
              child.send(msg as Parameters<typeof child.send>[0]);
            }
          : undefined,
    };
  }
}

export interface HealthCheckResponse {
  ok: boolean;
  status: number;
  body?: unknown;
}

export type HealthCheckFn = (
  url: string,
  signal?: AbortSignal
) => Promise<HealthCheckResponse>;

export type HttpPostFn = (
  url: string,
  signal?: AbortSignal
) => Promise<{ ok: boolean; status: number }>;

export async function defaultHealthCheck(
  url: string,
  signal?: AbortSignal
): Promise<HealthCheckResponse> {
  try {
    const res = await fetch(url, { method: "GET", signal });
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    return { ok: res.ok && res.status === 200, status: res.status, body };
  } catch {
    return { ok: false, status: 0 };
  }
}

export async function defaultHttpPost(
  url: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; status: number }> {
  const res = await fetch(url, { method: "POST", signal });
  return { ok: res.ok, status: res.status };
}

export interface BlueGreenSupervisorOptions {
  launcher?: ProcessLauncher;
  healthCheck?: HealthCheckFn;
  httpPost?: HttpPostFn;
  onStatusChange?: (status: SelfModStatus, detail?: string) => void;
}

export interface BlueGreenSwapOptions {
  greenScriptPath: string;
  greenArgs?: string[];
  greenPort: number;
  greenHost?: string;
  greenCwd?: string;
  greenEnv?: Record<string, string>;
  dbPath?: string;
  blueProcess?: ManagedProcess;
  blueUrl?: string;
  healthCheckTimeoutMs?: number;
  healthCheckIntervalMs?: number;
  drainBlue?: () => Promise<void>;
  promoteCheckout?: () => Promise<void>;
  promoteGreen?: (greenBaseUrl: string) => Promise<void>;
  rollback?: (reason: string) => Promise<void>;
  ensureBlueAlive?: () => Promise<void>;
}

export type BlueGreenSwapResult =
  | {
      ok: true;
      activeSlot: "green";
      greenProcess: ManagedProcess;
      greenUrl: string;
      rolledBack: false;
    }
  | {
      ok: false;
      activeSlot: "blue";
      rolledBack: true;
      reason: string;
    };

/**
 * Implements the DS-4 Blue/Green server swap protocol:
 * 1. Boots green server in read-only SQLite mode (`SQLITE_READ_ONLY=1`) on a staging port.
 * 2. Polls green `/healthz` until healthy, racing against early process exit and timeout.
 * 3. On pass: drains blue -> promotes live checkout -> promotes green to RW -> terminates blue.
 * 4. On crash, non-200, timeout, or swap error: kills green, runs rollback, keeps blue alive.
 */
export class BlueGreenSupervisor {
  private readonly launcher: ProcessLauncher;
  private readonly healthCheck: HealthCheckFn;
  private readonly httpPost: HttpPostFn;
  private readonly onStatusChange?: (status: SelfModStatus, detail?: string) => void;

  constructor(options: BlueGreenSupervisorOptions = {}) {
    this.launcher = options.launcher ?? new NodeChildProcessLauncher();
    this.healthCheck = options.healthCheck ?? defaultHealthCheck;
    this.httpPost = options.httpPost ?? defaultHttpPost;
    this.onStatusChange = options.onStatusChange;
  }

  private emitStatus(status: SelfModStatus, detail?: string): void {
    this.onStatusChange?.(status, detail);
  }

  async swap(options: BlueGreenSwapOptions): Promise<BlueGreenSwapResult> {
    const host = options.greenHost ?? "127.0.0.1";
    const greenBaseUrl = `http://${host}:${options.greenPort}`;
    const healthUrl = `${greenBaseUrl}/healthz`;
    const timeoutMs = options.healthCheckTimeoutMs ?? 5000;
    const intervalMs = options.healthCheckIntervalMs ?? 50;

    const greenEnv: Record<string, string> = {
      ...(options.greenEnv ?? {}),
      SQLITE_READ_ONLY: "1",
      PORT: String(options.greenPort),
    };
    if (options.dbPath) {
      greenEnv.DB_PATH = options.dbPath;
    }

    const greenProcess = this.launcher.spawn({
      scriptPath: options.greenScriptPath,
      args: options.greenArgs,
      cwd: options.greenCwd,
      env: greenEnv,
    });

    const healthOutcome = await this.waitForHealthy(
      greenProcess,
      healthUrl,
      timeoutMs,
      intervalMs
    );

    if (!healthOutcome.ok) {
      return this.rollbackSwap(greenProcess, options, healthOutcome.reason);
    }

    this.emitStatus("swapping", `Swapping traffic to green at ${greenBaseUrl}`);

    try {
      // 1. Drain blue (flush WAL, stop writes, close DB)
      if (options.drainBlue) {
        await options.drainBlue();
      } else if (options.blueUrl) {
        const drainRes = await this.httpPost(`${options.blueUrl}/admin/drain`);
        if (!drainRes.ok) {
          throw new Error(
            `Blue drain endpoint returned HTTP ${drainRes.status}`
          );
        }
      }

      // 2. Promote live checkout (so Vite HMR picks up verified frontend changes)
      if (options.promoteCheckout) {
        await options.promoteCheckout();
      }

      // 3. Promote green to read-write mode
      if (options.promoteGreen) {
        await options.promoteGreen(greenBaseUrl);
      } else {
        const promoteRes = await this.httpPost(`${greenBaseUrl}/admin/promote`);
        if (!promoteRes.ok) {
          throw new Error(
            `Green promote endpoint returned HTTP ${promoteRes.status}`
          );
        }
      }

      // 4. Terminate blue cleanly
      options.blueProcess?.kill("SIGTERM");
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : `Swap failed: ${String(err)}`;
      return this.rollbackSwap(greenProcess, options, reason);
    }

    this.emitStatus("idle");

    return {
      ok: true,
      activeSlot: "green",
      greenProcess,
      greenUrl: greenBaseUrl,
      rolledBack: false,
    };
  }

  private async waitForHealthy(
    greenProcess: ManagedProcess,
    healthUrl: string,
    timeoutMs: number,
    intervalMs: number
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const exitState: { info: ProcessExitInfo | null } = { info: null };
    const exitWatcher = greenProcess.exitPromise.then((info) => {
      exitState.info = info;
      return { type: "exit" as const, info };
    });

    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (exitState.info !== null) {
        return {
          ok: false,
          reason: `Green server exited prematurely (code=${String(exitState.info.code)}, signal=${String(exitState.info.signal)})`,
        };
      }

      const checkResult = await Promise.race([
        this.healthCheck(healthUrl).then((res) => ({
          type: "health" as const,
          res,
        })),
        exitWatcher,
      ]);

      if (checkResult.type === "exit") {
        return {
          ok: false,
          reason: `Green server exited prematurely (code=${String(checkResult.info.code)}, signal=${String(checkResult.info.signal)})`,
        };
      }

      if (checkResult.res.ok && checkResult.res.status === 200) {
        return { ok: true };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }

      const sleepMs = Math.min(intervalMs, remaining);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const sleepPromise = new Promise<{ type: "sleep" }>((resolve) => {
        timer = setTimeout(() => resolve({ type: "sleep" }), sleepMs);
      });

      const waitOutcome = await Promise.race([sleepPromise, exitWatcher]);
      if (timer) clearTimeout(timer);

      if (waitOutcome.type === "exit") {
        return {
          ok: false,
          reason: `Green server exited prematurely (code=${String(waitOutcome.info.code)}, signal=${String(waitOutcome.info.signal)})`,
        };
      }
    }

    return {
      ok: false,
      reason: `Green server /healthz timed out after ${timeoutMs}ms`,
    };
  }

  private async rollbackSwap(
    greenProcess: ManagedProcess,
    options: BlueGreenSwapOptions,
    reason: string
  ): Promise<BlueGreenSwapResult> {
    try {
      greenProcess.kill("SIGTERM");
    } catch {
      // Ignore if already exited
    }

    await options.rollback?.(reason);
    await options.ensureBlueAlive?.();
    this.emitStatus("rolled_back", reason);

    return {
      ok: false,
      activeSlot: "blue",
      rolledBack: true,
      reason,
    };
  }
}
