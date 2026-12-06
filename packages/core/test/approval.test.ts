import { describe, expect, it, vi } from "vitest";
import {
  ApprovalGate,
  createAutoApproveGate,
  createDenyAllGate,
  createRuleBasedGate,
  type ApprovalDecision,
  type ApprovalRequest,
} from "../src/hardening/approval.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ApprovalGate", () => {
  it("serializes concurrent approval prompts so prompt 2 never starts before prompt 1 resolves", async () => {
    const events: string[] = [];
    const deferred1 = createDeferred<boolean>();
    const deferred2 = createDeferred<ApprovalDecision>();

    const gate = new ApprovalGate({
      prompter: async (req) => {
        events.push(`start:${req.toolName}:${req.action}`);
        if (req.toolName === "write_file") {
          const result = await deferred1.promise;
          events.push(`end:${req.toolName}:${req.action}`);
          return result;
        }
        const result = await deferred2.promise;
        events.push(`end:${req.toolName}:${req.action}`);
        return result;
      },
    });

    const p1 = gate.requestApproval({
      toolName: "write_file",
      action: "create_file",
      args: { path: "a.ts" },
      riskLevel: "medium",
    });

    const p2 = gate.requestApproval({
      toolName: "shell",
      action: "shell_write",
      args: { command: "npm test" },
      riskLevel: "high",
    });

    // Give microtasks a chance to run; prompt 2 must NOT have started yet
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["start:write_file:create_file"]);

    deferred1.resolve(true);
    const d1 = await p1;
    expect(d1).toEqual({ approved: true });

    // Now prompt 2 should have started
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([
      "start:write_file:create_file",
      "end:write_file:create_file",
      "start:shell:shell_write",
    ]);

    deferred2.resolve({ approved: false, reason: "Command modifies workspace" });
    const d2 = await p2;
    expect(d2).toEqual({ approved: false, reason: "Command modifies workspace" });

    expect(events).toEqual([
      "start:write_file:create_file",
      "end:write_file:create_file",
      "start:shell:shell_write",
      "end:shell:shell_write",
    ]);
  });

  it("gates create_file, overwrite_file, shell_write, and store_memory actions and records audit history", async () => {
    const seenActions: string[] = [];
    const gate = new ApprovalGate(async (req) => {
      seenActions.push(req.action);
      if (req.action === "overwrite_file") {
        return { approved: false, reason: "Overwriting existing file denied" };
      }
      return true;
    });

    const requests: ApprovalRequest[] = [
      { toolName: "write_file", action: "create_file", args: { path: "new.ts" }, riskLevel: "medium" },
      { toolName: "write_file", action: "overwrite_file", args: { path: "old.ts" }, riskLevel: "high" },
      { toolName: "shell", action: "shell_write", args: { command: "npm run build" }, riskLevel: "high" },
      { toolName: "store_memory", action: "store_memory", args: { fact: "Use tabs" }, riskLevel: "medium" },
    ];

    const decisions = [];
    for (const req of requests) {
      decisions.push(await gate.requestApproval(req));
    }

    expect(seenActions).toEqual(["create_file", "overwrite_file", "shell_write", "store_memory"]);
    expect(decisions[0]?.approved).toBe(true);
    expect(decisions[1]).toEqual({ approved: false, reason: "Overwriting existing file denied" });
    expect(decisions[2]?.approved).toBe(true);
    expect(decisions[3]?.approved).toBe(true);

    const history = gate.getHistory();
    expect(history).toHaveLength(4);
    expect(history[1]?.request.action).toBe("overwrite_file");
    expect(history[1]?.decision.reason).toBe("Overwriting existing file denied");
    expect(typeof history[0]?.timestamp).toBe("string");
  });

  it("auto-approves low-risk requests when autoApproveLowRisk is enabled", async () => {
    const prompter = vi.fn(async () => false);
    const gate = new ApprovalGate({ prompter, autoApproveLowRisk: true });

    const low = await gate.requestApproval({
      toolName: "read_file",
      action: "custom",
      args: { path: "README.md" },
      riskLevel: "low",
    });

    expect(low.approved).toBe(true);
    expect(prompter).not.toHaveBeenCalled();

    const high = await gate.requestApproval({
      toolName: "shell",
      action: "shell_write",
      args: { command: "rm -rf dist" },
      riskLevel: "high",
    });

    expect(high.approved).toBe(false);
    expect(high.reason).toBeTruthy();
    expect(prompter).toHaveBeenCalledTimes(1);
    expect(gate.getHistory()).toHaveLength(2);
  });

  it("recovers queue if a prompter throws on an earlier request", async () => {
    let callCount = 0;
    const gate = new ApprovalGate(async () => {
      callCount += 1;
      if (callCount === 1) {
        throw new Error("stdin closed");
      }
      return true;
    });

    const p1 = gate.requestApproval({
      toolName: "write_file",
      action: "create_file",
      args: { path: "a.ts" },
      riskLevel: "medium",
    });
    const p2 = gate.requestApproval({
      toolName: "store_memory",
      action: "store_memory",
      args: { fact: "remember" },
      riskLevel: "medium",
    });

    await expect(p1).rejects.toThrow("stdin closed");
    await expect(p2).resolves.toEqual({ approved: true });
  });

  it("provides createAutoApproveGate, createDenyAllGate, and createRuleBasedGate helpers", async () => {
    const autoGate = createAutoApproveGate();
    expect(
      (
        await autoGate.requestApproval({
          toolName: "shell",
          action: "shell_write",
          args: { command: "npm test" },
          riskLevel: "high",
        })
      ).approved,
    ).toBe(true);

    const denyGate = createDenyAllGate("Policy forbids mutations");
    expect(
      await denyGate.requestApproval({
        toolName: "write_file",
        action: "create_file",
        args: { path: "a.ts" },
        riskLevel: "medium",
      }),
    ).toEqual({ approved: false, reason: "Policy forbids mutations" });

    const ruleGate = createRuleBasedGate([
      {
        match: (req) => req.action === "store_memory",
        decision: { approved: true },
      },
      {
        match: (req) => req.action === "shell_write",
        decision: { approved: false, reason: "Shell writes require manual review" },
      },
    ]);

    expect(
      await ruleGate.requestApproval({
        toolName: "store_memory",
        action: "store_memory",
        args: { fact: "ok" },
        riskLevel: "medium",
      }),
    ).toEqual({ approved: true });

    expect(
      await ruleGate.requestApproval({
        toolName: "shell",
        action: "shell_write",
        args: { command: "npm test" },
        riskLevel: "high",
      }),
    ).toEqual({ approved: false, reason: "Shell writes require manual review" });

    // Unmatched rule defaults to deny
    const unmatched = await ruleGate.requestApproval({
      toolName: "write_file",
      action: "overwrite_file",
      args: { path: "x.ts" },
      riskLevel: "high",
    });
    expect(unmatched.approved).toBe(false);
    expect(unmatched.reason).toBeTruthy();
  });
});
