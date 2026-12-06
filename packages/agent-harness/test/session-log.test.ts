import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Message } from "@self-evolving/core";
import { SessionLog, listSessions } from "../src/hardening/session-log.js";

describe("SessionLog", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "session-log-test-"));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("returns empty history with recoveredTornLine=false when log file does not exist", async () => {
    const log = new SessionLog({ sessionDir: tempDir, sessionId: "missing" });
    const result = await log.load();

    expect(result).toEqual({ messages: [], recoveredTornLine: false });
  });

  it("appends and loads messages in round-trip order including tool calls and unicode", async () => {
    const log = new SessionLog({ sessionDir: tempDir, sessionId: "session-1" });
    const m1: Message = { role: "user", content: "Hello 🌍" };
    const m2: Message = {
      role: "assistant",
      content: "Calling tool",
      toolCalls: [{ id: "tc-1", name: "read_file", arguments: { path: "a.txt" } }],
    };
    const m3: Message = {
      role: "tool",
      content: "file contents",
      toolCallId: "tc-1",
    };

    await log.append(m1);
    await log.appendMany([m2, m3]);

    const loaded = await log.load();
    expect(loaded.recoveredTornLine).toBe(false);
    expect(loaded.messages).toEqual([m1, m2, m3]);
  });

  it("serializes concurrent Promise.all appends via per-session mutex without corruption", async () => {
    const log = new SessionLog({ sessionDir: tempDir, sessionId: "concurrent" });
    const count = 40;
    const messages: Message[] = Array.from({ length: count }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `msg-${i}-${"payload".repeat(20)}`,
    }));

    await Promise.all(messages.map((m) => log.append(m)));

    const loaded = await log.load();
    expect(loaded.recoveredTornLine).toBe(false);
    expect(loaded.messages).toHaveLength(count);
    const contents = new Set(loaded.messages.map((m) => m.content));
    expect(contents.size).toBe(count);
  });

  it("recovers from a trailing torn line, truncates the torn tail on disk, and allows subsequent appends", async () => {
    const log = new SessionLog({ sessionDir: tempDir, sessionId: "torn" });
    const m1: Message = { role: "user", content: "first message 🚀" };
    const m2: Message = { role: "assistant", content: "second message" };
    await log.appendMany([m1, m2]);

    // Simulate crash mid-write leaving a truncated trailing JSON line
    const filePath = path.join(tempDir, "torn.jsonl");
    await fs.appendFile(filePath, '{"role":"user","content":"truncated', "utf8");

    const recovered = await log.load();
    expect(recovered.recoveredTornLine).toBe(true);
    expect(recovered.messages).toEqual([m1, m2]);

    // Verify file on disk was truncated cleanly back to last valid newline boundary
    const rawAfterRecovery = await fs.readFile(filePath, "utf8");
    expect(rawAfterRecovery).toBe(
      `${JSON.stringify(m1)}\n${JSON.stringify(m2)}\n`
    );

    // Subsequent append and load work cleanly without torn-line flag
    const m3: Message = { role: "user", content: "after recovery" };
    await log.append(m3);

    const reloaded = await log.load();
    expect(reloaded.recoveredTornLine).toBe(false);
    expect(reloaded.messages).toEqual([m1, m2, m3]);
  });

  it("throws a descriptive error if a non-trailing line is corrupted", async () => {
    const filePath = path.join(tempDir, "corrupt-mid.jsonl");
    const valid1 = JSON.stringify({ role: "user", content: "ok1" });
    const valid2 = JSON.stringify({ role: "assistant", content: "ok2" });
    await fs.writeFile(filePath, `${valid1}\n{not-json}\n${valid2}\n`, "utf8");

    const log = new SessionLog({ sessionDir: tempDir, sessionId: "corrupt-mid" });
    await expect(log.load()).rejects.toThrow(/line 2/i);
  });

  it("atomically rewrites compacted messages via temp file + rename leaving no .tmp files behind", async () => {
    const log = new SessionLog({ sessionDir: tempDir, sessionId: "compact" });
    await log.appendMany([
      { role: "user", content: "old-1" },
      { role: "assistant", content: "old-2" },
      { role: "user", content: "old-3" },
    ]);

    const compacted: Message[] = [
      { role: "system", content: "Summary of old messages" },
      { role: "user", content: "new-turn" },
    ];
    await log.rewrite(compacted);

    const loaded = await log.load();
    expect(loaded.recoveredTornLine).toBe(false);
    expect(loaded.messages).toEqual(compacted);

    const entries = await fs.readdir(tempDir);
    expect(entries).toEqual(["compact.jsonl"]);
    expect(entries.some((e) => e.includes(".tmp."))).toBe(false);
  });

  it("lists existing session IDs and ignores non-jsonl or missing directories", async () => {
    const missingDir = path.join(tempDir, "does-not-exist");
    expect(await listSessions(missingDir)).toEqual([]);

    const s1 = new SessionLog({ sessionDir: tempDir, sessionId: "beta" });
    const s2 = new SessionLog({ sessionDir: tempDir, sessionId: "alpha" });
    await s1.append({ role: "user", content: "hi" });
    await s2.append({ role: "user", content: "hello" });
    await fs.writeFile(path.join(tempDir, "notes.txt"), "ignore me", "utf8");

    const sessions = await listSessions(tempDir);
    expect(sessions).toEqual(["alpha", "beta"]);
  });
});
