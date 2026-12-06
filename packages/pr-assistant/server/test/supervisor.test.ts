import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { SelfModStatus } from "@self-evolving/pr-assistant-shared";
import {
  BlueGreenSupervisor,
  NodeChildProcessLauncher,
  type ManagedProcess,
  type ProcessExitInfo,
  type ProcessLauncher,
  type ProcessSpawnSpec,
} from "../src/self-mod/supervisor.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOOD_SERVER_FIXTURE = path.join(__dirname, "fixtures", "good-server.mjs");
const CRASH_SERVER_FIXTURE = path.join(__dirname, "fixtures", "crash-server.mjs");

function createFakeProcess(): {
  proc: ManagedProcess;
  resolveExit: (info: ProcessExitInfo) => void;
  killedSignals: Array<NodeJS.Signals | undefined>;
} {
  let resolveExit!: (info: ProcessExitInfo) => void;
  const exitPromise = new Promise<ProcessExitInfo>((resolve) => {
    resolveExit = resolve;
  });
  const killedSignals: Array<NodeJS.Signals | undefined> = [];
  const proc: ManagedProcess = {
    pid: 4242,
    exitPromise,
    kill(signal?: NodeJS.Signals) {
      killedSignals.push(signal);
      resolveExit({ code: 0, signal: signal ?? "SIGTERM" });
    },
  };
  return { proc, resolveExit, killedSignals };
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (typeof addr === "object" && addr) {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Could not determine free port")));
      }
    });
  });
}

const activeProcesses: ManagedProcess[] = [];

afterEach(async () => {
  while (activeProcesses.length > 0) {
    const proc = activeProcesses.pop();
    if (proc) {
      proc.kill("SIGTERM");
      await Promise.race([
        proc.exitPromise,
        new Promise((r) => setTimeout(r, 300)),
      ]);
    }
  }
});

describe("BlueGreenSupervisor (unit with mocked ProcessLauncher)", () => {
  it("boots green in SQLITE_READ_ONLY=1 mode, polls /healthz, drains blue, promotes checkout & green, and terminates blue", async () => {
    const spawnedSpecs: ProcessSpawnSpec[] = [];
    const greenFake = createFakeProcess();
    const blueFake = createFakeProcess();
    const sequence: string[] = [];
    const statuses: SelfModStatus[] = [];

    const launcher: ProcessLauncher = {
      spawn(spec) {
        spawnedSpecs.push(spec);
        sequence.push("spawn_green");
        return greenFake.proc;
      },
    };

    let healthAttempts = 0;
    const supervisor = new BlueGreenSupervisor({
      launcher,
      onStatusChange: (status) => statuses.push(status),
      healthCheck: async (url) => {
        healthAttempts += 1;
        sequence.push(`healthz_${healthAttempts}:${url}`);
        if (healthAttempts < 2) {
          return { ok: false, status: 503 };
        }
        return { ok: true, status: 200, body: { status: "ok", readOnly: true } };
      },
    });

    const result = await supervisor.swap({
      greenScriptPath: "/fake/server.mjs",
      greenPort: 4100,
      dbPath: "/tmp/test.sqlite",
      blueProcess: blueFake.proc,
      healthCheckIntervalMs: 5,
      healthCheckTimeoutMs: 1000,
      drainBlue: async () => {
        sequence.push("drain_blue");
      },
      promoteCheckout: async () => {
        sequence.push("promote_checkout");
      },
      promoteGreen: async (greenUrl) => {
        sequence.push(`promote_green:${greenUrl}`);
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.activeSlot).toBe("green");
    expect(result.rolledBack).toBe(false);
    expect(spawnedSpecs).toHaveLength(1);
    expect(spawnedSpecs[0].env.SQLITE_READ_ONLY).toBe("1");
    expect(spawnedSpecs[0].env.PORT).toBe("4100");
    expect(spawnedSpecs[0].env.DB_PATH).toBe("/tmp/test.sqlite");

    expect(sequence).toEqual([
      "spawn_green",
      "healthz_1:http://127.0.0.1:4100/healthz",
      "healthz_2:http://127.0.0.1:4100/healthz",
      "drain_blue",
      "promote_checkout",
      "promote_green:http://127.0.0.1:4100",
    ]);

    expect(blueFake.killedSignals).toEqual(["SIGTERM"]);
    expect(statuses).toEqual(["swapping", "idle"]);
  });

  it("auto-rolls back immediately when green crashes during startup", async () => {
    const greenFake = createFakeProcess();
    const blueFake = createFakeProcess();
    const statuses: SelfModStatus[] = [];
    let rollbackReason: string | undefined;
    let blueEnsured = false;

    const launcher: ProcessLauncher = {
      spawn() {
        // Simulate immediate crash
        queueMicrotask(() => greenFake.resolveExit({ code: 1, signal: null }));
        return greenFake.proc;
      },
    };

    const supervisor = new BlueGreenSupervisor({
      launcher,
      onStatusChange: (status) => statuses.push(status),
      healthCheck: async () => ({ ok: false, status: 503 }),
    });

    const result = await supervisor.swap({
      greenScriptPath: "/fake/crash.mjs",
      greenPort: 4101,
      blueProcess: blueFake.proc,
      healthCheckIntervalMs: 50,
      healthCheckTimeoutMs: 2000,
      rollback: async (reason) => {
        rollbackReason = reason;
      },
      ensureBlueAlive: async () => {
        blueEnsured = true;
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.activeSlot).toBe("blue");
    expect(result.rolledBack).toBe(true);
    expect(result.reason).toContain("exited");
    expect(rollbackReason).toBe(result.reason);
    expect(blueEnsured).toBe(true);
    expect(blueFake.killedSignals).toEqual([]);
    expect(statuses).toEqual(["rolled_back"]);
  });

  it("auto-rolls back and kills green on /healthz timeout", async () => {
    const greenFake = createFakeProcess();
    const blueFake = createFakeProcess();
    const statuses: SelfModStatus[] = [];
    let rolledBack = false;

    const launcher: ProcessLauncher = {
      spawn() {
        return greenFake.proc;
      },
    };

    const supervisor = new BlueGreenSupervisor({
      launcher,
      onStatusChange: (status) => statuses.push(status),
      healthCheck: async () => ({ ok: false, status: 500 }),
    });

    const result = await supervisor.swap({
      greenScriptPath: "/fake/slow.mjs",
      greenPort: 4102,
      blueProcess: blueFake.proc,
      healthCheckIntervalMs: 10,
      healthCheckTimeoutMs: 60,
      rollback: async () => {
        rolledBack = true;
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.rolledBack).toBe(true);
    expect(result.reason).toContain("timed out");
    expect(rolledBack).toBe(true);
    expect(greenFake.killedSignals.length).toBeGreaterThan(0);
    expect(blueFake.killedSignals).toEqual([]);
    expect(statuses).toEqual(["rolled_back"]);
  });

  it("uses HTTP /admin/drain and /admin/promote when custom hooks are omitted", async () => {
    const greenFake = createFakeProcess();
    const blueFake = createFakeProcess();
    const postUrls: string[] = [];

    const supervisor = new BlueGreenSupervisor({
      launcher: { spawn: () => greenFake.proc },
      healthCheck: async () => ({ ok: true, status: 200 }),
      httpPost: async (url) => {
        postUrls.push(url);
        return { ok: true, status: 200 };
      },
    });

    const result = await supervisor.swap({
      greenScriptPath: "/fake/server.mjs",
      greenPort: 4103,
      blueProcess: blueFake.proc,
      blueUrl: "http://127.0.0.1:4100",
    });

    expect(result.ok).toBe(true);
    expect(postUrls).toEqual([
      "http://127.0.0.1:4100/admin/drain",
      "http://127.0.0.1:4103/admin/promote",
    ]);
    expect(blueFake.killedSignals).toEqual(["SIGTERM"]);
  });

  it("rolls back and keeps blue alive if promoteGreen fails", async () => {
    const greenFake = createFakeProcess();
    const blueFake = createFakeProcess();
    const statuses: SelfModStatus[] = [];
    let rollbackReason: string | undefined;
    let blueEnsured = false;

    const supervisor = new BlueGreenSupervisor({
      launcher: { spawn: () => greenFake.proc },
      healthCheck: async () => ({ ok: true, status: 200 }),
      onStatusChange: (s) => statuses.push(s),
    });

    const result = await supervisor.swap({
      greenScriptPath: "/fake/server.mjs",
      greenPort: 4104,
      blueProcess: blueFake.proc,
      drainBlue: async () => {},
      promoteGreen: async () => {
        throw new Error("SQLite WAL lock busy");
      },
      rollback: async (reason) => {
        rollbackReason = reason;
      },
      ensureBlueAlive: async () => {
        blueEnsured = true;
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.rolledBack).toBe(true);
    expect(result.reason).toContain("SQLite WAL lock busy");
    expect(rollbackReason).toContain("SQLite WAL lock busy");
    expect(blueEnsured).toBe(true);
    expect(greenFake.killedSignals).toEqual(["SIGTERM"]);
    expect(blueFake.killedSignals).toEqual([]);
    expect(statuses).toEqual(["swapping", "rolled_back"]);
  });
});

describe("BlueGreenSupervisor (real OS child-process integration)", () => {
  it("swaps real blue -> green HTTP servers via /healthz, /admin/drain, and /admin/promote", async () => {
    const launcher = new NodeChildProcessLauncher();
    const bluePort = await getFreePort();
    const greenPort = await getFreePort();

    const blueProc = launcher.spawn({
      scriptPath: GOOD_SERVER_FIXTURE,
      env: { ...process.env, PORT: String(bluePort), SQLITE_READ_ONLY: "0" },
    });
    activeProcesses.push(blueProc);

    // Wait briefly for blue to be healthy
    const blueUrl = `http://127.0.0.1:${bluePort}`;
    const start = Date.now();
    while (Date.now() - start < 2000) {
      try {
        const res = await fetch(`${blueUrl}/healthz`);
        if (res.ok) break;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    const statuses: SelfModStatus[] = [];
    const supervisor = new BlueGreenSupervisor({
      launcher,
      onStatusChange: (s) => statuses.push(s),
    });

    const swapResult = await supervisor.swap({
      greenScriptPath: GOOD_SERVER_FIXTURE,
      greenPort,
      blueProcess: blueProc,
      blueUrl,
      healthCheckIntervalMs: 20,
      healthCheckTimeoutMs: 3000,
    });

    expect(swapResult.ok).toBe(true);
    if (!swapResult.ok) return;

    activeProcesses.push(swapResult.greenProcess);
    expect(swapResult.activeSlot).toBe("green");
    expect(statuses).toEqual(["swapping", "idle"]);

    // Verify green is now promoted to read-write (readOnly === false)
    const greenHealth = await fetch(`${swapResult.greenUrl}/healthz`);
    expect(greenHealth.status).toBe(200);
    const body = (await greenHealth.json()) as { status: string; readOnly: boolean };
    expect(body.status).toBe("ok");
    expect(body.readOnly).toBe(false);

    // Verify blue exited cleanly
    const blueExit = await blueProc.exitPromise;
    expect(blueExit.code === 0 || blueExit.signal === "SIGTERM").toBe(true);
  });

  it("auto-rolls back in <1s when real green fixture crashes on boot", async () => {
    const launcher = new NodeChildProcessLauncher();
    const greenPort = await getFreePort();
    const statuses: SelfModStatus[] = [];
    let rollbackCalled = false;

    const supervisor = new BlueGreenSupervisor({
      launcher,
      onStatusChange: (s) => statuses.push(s),
    });

    const t0 = Date.now();
    const result = await supervisor.swap({
      greenScriptPath: CRASH_SERVER_FIXTURE,
      greenPort,
      healthCheckIntervalMs: 25,
      healthCheckTimeoutMs: 3000,
      rollback: async () => {
        rollbackCalled = true;
      },
    });
    const elapsedMs = Date.now() - t0;

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.rolledBack).toBe(true);
    expect(result.activeSlot).toBe("blue");
    expect(rollbackCalled).toBe(true);
    expect(statuses).toEqual(["rolled_back"]);
    expect(elapsedMs).toBeLessThan(1000);
  });
});
