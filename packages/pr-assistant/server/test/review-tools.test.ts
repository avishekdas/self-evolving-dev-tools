import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PathJailError } from "@self-evolving/core";
import type {
  SequencedSessionEvent,
  SessionEventPayload,
} from "@self-evolving/pr-assistant-shared";
import type {
  PullRequestInfo,
  SessionEventBus,
  SessionEventListener,
} from "../src/types.js";
import {
  SelfModController,
  SelfModGuardError,
  createReviewTools,
  createSelfModTools,
} from "../src/review-tools.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function createTestEventBus(): {
  bus: SessionEventBus;
  events: SequencedSessionEvent[];
} {
  let seq = 0;
  const listeners = new Map<string, Set<SessionEventListener>>();
  const events: SequencedSessionEvent[] = [];

  const bus: SessionEventBus = {
    serverBootId: "boot-test-1",
    subscribe(sessionId: string, listener: SessionEventListener) {
      let set = listeners.get(sessionId);
      if (!set) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
      };
    },
    publish(sessionId: string, event: SessionEventPayload): SequencedSessionEvent {
      seq += 1;
      const sequenced: SequencedSessionEvent = {
        seq,
        sessionId,
        timestamp: new Date().toISOString(),
        event,
      };
      events.push(sequenced);
      for (const listener of listeners.get(sessionId) ?? []) {
        listener(sequenced);
      }
      return sequenced;
    },
  };

  return { bus, events };
}

const samplePr: PullRequestInfo = {
  number: 42,
  title: "Add JWT auth",
  body: "Adds token verification",
  author: "alice",
  baseBranch: "main",
  headBranch: "pr-42",
  headSha: "deadbeef",
  files: [
    {
      filename: "src/auth.ts",
      status: "added",
      additions: 10,
      deletions: 0,
      patch: "@@ -0,0 +1,10 @@\n+export function verifyToken() { return true; }",
    },
    {
      filename: "src/index.ts",
      status: "modified",
      additions: 2,
      deletions: 1,
      patch: "@@ -1 +1,2 @@\n+import { verifyToken } from './auth.js';",
    },
  ],
  diff: [
    "diff --git a/src/auth.ts b/src/auth.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/auth.ts",
    "@@ -0,0 +1,2 @@",
    "+export function verifyToken() { return true; }",
    "diff --git a/src/index.ts b/src/index.ts",
    "--- a/src/index.ts",
    "+++ b/src/index.ts",
    "@@ -1 +1,2 @@",
    "+import { verifyToken } from './auth.js';",
  ].join("\n"),
};

describe("createReviewTools", () => {
  it("update_diagram validates DiagramState and publishes diagram_update event", async () => {
    const { bus, events } = createTestEventBus();
    const tools = createReviewTools({
      sessionId: "sess-1",
      eventBus: bus,
      getPullRequest: () => samplePr,
    });

    const updateDiagram = tools.find((t) => t.name === "update_diagram")!;
    expect(updateDiagram).toBeDefined();

    const result = await updateDiagram.executeRaw({
      title: "Auth Flow",
      nodes: [
        { id: "n1", label: "Auth Middleware", filePath: "src/auth.ts", status: "added" },
        { id: "n2", label: "Entrypoint", filePath: "src/index.ts", status: "modified" },
      ],
      edges: [{ id: "e1", source: "n2", target: "n1", label: "verifies" }],
    });

    expect(result).toContain("Auth Flow");
    expect(events).toHaveLength(1);
    expect(events[0]?.sessionId).toBe("sess-1");
    expect(events[0]?.event.type).toBe("diagram_update");
    if (events[0]?.event.type === "diagram_update") {
      expect(events[0].event.diagram.nodes).toHaveLength(2);
      expect(events[0].event.diagram.edges).toHaveLength(1);
    }

    // Invalid payload returns validation error and does not publish
    const invalidRes = await updateDiagram.executeRaw({
      nodes: [{ id: "", label: "Bad" }],
      edges: [],
    });
    expect(invalidRes).toContain("Validation error");
    expect(events).toHaveLength(1);
  });

  it("update_checklist validates ChecklistState and publishes checklist_update event", async () => {
    const { bus, events } = createTestEventBus();
    const tools = createReviewTools({
      sessionId: "sess-2",
      eventBus: bus,
      getPullRequest: () => samplePr,
    });

    const updateChecklist = tools.find((t) => t.name === "update_checklist")!;
    expect(updateChecklist).toBeDefined();

    const result = await updateChecklist.executeRaw({
      items: [
        { id: "c1", label: "Tests cover happy path", status: "yes", note: "Verified" },
        { id: "c2", label: "Handles expired tokens", status: "no", note: "Missing check" },
      ],
    });

    expect(result).toContain("2");
    expect(events).toHaveLength(1);
    expect(events[0]?.event.type).toBe("checklist_update");
    if (events[0]?.event.type === "checklist_update") {
      expect(events[0].event.checklist.items).toHaveLength(2);
    }
  });

  it("inspect_diff returns full diff or filters by optional filePath", async () => {
    const { bus } = createTestEventBus();
    const tools = createReviewTools({
      sessionId: "sess-3",
      eventBus: bus,
      getPullRequest: () => samplePr,
    });

    const inspectDiff = tools.find((t) => t.name === "inspect_diff")!;
    expect(inspectDiff).toBeDefined();

    const fullDiff = await inspectDiff.executeRaw({});
    expect(fullDiff).toContain("src/auth.ts");
    expect(fullDiff).toContain("src/index.ts");

    const filteredDiff = await inspectDiff.executeRaw({ filePath: "src/auth.ts" });
    expect(filteredDiff).toContain("src/auth.ts");
    expect(filteredDiff).toContain("verifyToken");
    expect(filteredDiff).not.toContain("import { verifyToken }");

    const missingFile = await inspectDiff.executeRaw({ filePath: "src/nonexistent.ts" });
    expect(missingFile).toContain("No diff found");
  });
});

describe("SelfModController and write_app_file (SEC-2)", () => {
  it("starts disabled and rejects enableSelfMod without confirmed === true", () => {
    const { bus, events } = createTestEventBus();
    const controller = new SelfModController({
      sessionId: "sess-sm-1",
      eventBus: bus,
    });

    expect(controller.isSelfModEnabled()).toBe(false);

    expect(() => controller.enableSelfMod({ confirmed: false })).toThrow(
      SelfModGuardError
    );
    expect(controller.isSelfModEnabled()).toBe(false);
    expect(events).toHaveLength(0);

    controller.enableSelfMod({ confirmed: true, detail: "User clicked Enable Self-Mod" });
    expect(controller.isSelfModEnabled()).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toEqual({
      type: "self_mod_status",
      enabled: true,
      status: "idle",
      detail: "User clicked Enable Self-Mod",
    });

    controller.disableSelfMod("Done");
    expect(controller.isSelfModEnabled()).toBe(false);
    expect(events).toHaveLength(2);
    expect(events[1]?.event).toEqual({
      type: "self_mod_status",
      enabled: false,
      status: "idle",
      detail: "Done",
    });
  });

  it("write_app_file rejects when self-mod is disabled, enforces PathJail when enabled, and writes allowed files", async () => {
    const appDir = await makeTempDir("pr-selfmod-app-");
    const { bus } = createTestEventBus();
    const controller = new SelfModController({
      sessionId: "sess-sm-2",
      eventBus: bus,
    });

    const [writeAppFile] = createSelfModTools({
      controller,
      appSourceDir: appDir,
    });
    expect(writeAppFile?.name).toBe("write_app_file");

    // Disabled -> rejects with SelfModGuardError
    await expect(
      writeAppFile!.executeRaw({
        path: "src/widget.ts",
        content: "export const x = 1;\n",
      })
    ).rejects.toThrow(SelfModGuardError);

    // Enable with explicit confirmation
    controller.enableSelfMod({ confirmed: true });

    // Protected paths & traversal must be blocked by PathJail
    await expect(
      writeAppFile!.executeRaw({
        path: ".git/hooks/pre-commit",
        content: "#!/bin/sh\necho pwned\n",
      })
    ).rejects.toThrow(PathJailError);

    await expect(
      writeAppFile!.executeRaw({
        path: ".git/config",
        content: "[core]\n",
      })
    ).rejects.toThrow(PathJailError);

    await expect(
      writeAppFile!.executeRaw({
        path: ".env",
        content: "SECRET=123\n",
      })
    ).rejects.toThrow(PathJailError);

    await expect(
      writeAppFile!.executeRaw({
        path: "../escape.ts",
        content: "bad",
      })
    ).rejects.toThrow(PathJailError);

    // Legitimate app source file succeeds
    const okMsg = await writeAppFile!.executeRaw({
      path: "src/widget.ts",
      content: "export const widget = 'ok';\n",
    });
    expect(okMsg).toContain("src/widget.ts");

    const written = await fs.readFile(path.join(appDir, "src/widget.ts"), "utf-8");
    expect(written).toBe("export const widget = 'ok';\n");
  });
});
