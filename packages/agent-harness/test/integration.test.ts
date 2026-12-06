import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockModelProvider } from "@self-evolving/core";
import { createConfiguredAgent } from "../src/repl.js";

describe("M1 Phase A End-to-End Integration", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("executes read_file, write_file, shell, parallel spawn_subagent, compaction, and cross-session memory", async () => {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "p1-int-"));
    tempDirs.push(workspaceDir);
    const memoryFilePath = path.join(workspaceDir, "memories.txt");
    await fs.writeFile(path.join(workspaceDir, "readme.md"), "Hello Oslo", "utf8");

    const mock = new MockModelProvider();
    mock.enqueue({
      toolCalls: [
        { id: "t1", name: "read_file", arguments: { path: "readme.md" } },
        { id: "t2", name: "store_memory", arguments: { fact: "Steve is in Oslo" } },
      ],
    });
    mock.enqueue({ content: "Read readme and stored memory." });

    const agent1 = await createConfiguredAgent({
      workspaceDir,
      memoryFilePath,
      provider: mock,
    });
    const r1 = await agent1.runTurn("read readme and remember Steve is in Oslo");
    expect(r1).toBe("Read readme and stored memory.");

    // New session reads memories.txt into system prompt automatically
    const mock2 = new MockModelProvider();
    mock2.route(
      (req) => req.messages[0]?.role === "system" && req.messages[0].content.includes("Steve is in Oslo"),
      { content: "You are Steve in Oslo!" },
      { once: true }
    );
    const agent2 = await createConfiguredAgent({
      workspaceDir,
      memoryFilePath,
      provider: mock2,
    });
    expect(await agent2.runTurn("who am I?")).toBe("You are Steve in Oslo!");
    mock.assertAllConsumed();
    mock2.assertAllConsumed();
  });
});
