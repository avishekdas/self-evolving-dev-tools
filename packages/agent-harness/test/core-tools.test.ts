import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AnyToolDefinition } from "@self-evolving/core";
import { createCoreTools } from "../src/tools/core-tools.js";

function findTool(
  tools: readonly AnyToolDefinition[],
  name: string
): AnyToolDefinition {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    throw new Error(`Expected tool "${name}" to exist`);
  }
  return tool;
}

describe("createCoreTools", () => {
  let tempDir: string;
  let tools: AnyToolDefinition[];

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "core-tools-test-"));
    tools = createCoreTools(tempDir);
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it("exposes read_file, write_file, and shell with expected capabilities", () => {
    expect(tools.map((t) => t.name)).toEqual([
      "read_file",
      "write_file",
      "shell",
    ]);
    expect(findTool(tools, "read_file").capability).toBe("read-only");
    expect(findTool(tools, "write_file").capability).toBe("workspace-write");
    expect(findTool(tools, "shell").capability).toBe("workspace-write");
  });

  describe("read_file", () => {
    it("reads an entire UTF-8 file relative to workspaceDir", async () => {
      await fs.writeFile(
        path.join(tempDir, "hello.txt"),
        "line 1\nline 2\nline 3",
        "utf8"
      );

      const readFile = findTool(tools, "read_file");
      const result = await readFile.executeRaw({ path: "hello.txt" });

      expect(result).toBe("line 1\nline 2\nline 3");
    });

    it("returns 1-based inclusive line-numbered slice when startLine and endLine are provided", async () => {
      await fs.writeFile(
        path.join(tempDir, "spilled.log"),
        "alpha\nbeta\ngamma\ndelta\nepsilon",
        "utf8"
      );

      const readFile = findTool(tools, "read_file");
      const result = await readFile.executeRaw({
        path: "spilled.log",
        startLine: 2,
        endLine: 4,
      });

      expect(result).toBe("2: beta\n3: gamma\n4: delta");
    });

    it("supports startLine without endLine (reads through end of file)", async () => {
      await fs.writeFile(
        path.join(tempDir, "log.txt"),
        "one\ntwo\nthree\nfour",
        "utf8"
      );

      const readFile = findTool(tools, "read_file");
      const result = await readFile.executeRaw({
        path: "log.txt",
        startLine: 3,
      });

      expect(result).toBe("3: three\n4: four");
    });

    it("supports endLine without startLine (reads from line 1)", async () => {
      await fs.writeFile(
        path.join(tempDir, "log.txt"),
        "one\ntwo\nthree\nfour",
        "utf8"
      );

      const readFile = findTool(tools, "read_file");
      const result = await readFile.executeRaw({
        path: "log.txt",
        endLine: 2,
      });

      expect(result).toBe("1: one\n2: two");
    });

    it("returns an error message when startLine is greater than endLine", async () => {
      await fs.writeFile(path.join(tempDir, "log.txt"), "a\nb\nc", "utf8");

      const readFile = findTool(tools, "read_file");
      const result = await readFile.executeRaw({
        path: "log.txt",
        startLine: 4,
        endLine: 2,
      });

      expect(result).toContain("startLine");
      expect(result).toContain("endLine");
    });

    it("returns a helpful error string when the file does not exist", async () => {
      const readFile = findTool(tools, "read_file");
      const result = await readFile.executeRaw({ path: "missing.txt" });

      expect(result).toContain("Error reading file");
      expect(result).toContain("missing.txt");
    });

    it("validates arguments via Zod schema", async () => {
      const readFile = findTool(tools, "read_file");
      const emptyPath = await readFile.executeRaw({ path: "" });
      const badLine = await readFile.executeRaw({
        path: "a.txt",
        startLine: 0,
      });

      expect(emptyPath).toContain('Validation error in tool "read_file"');
      expect(badLine).toContain('Validation error in tool "read_file"');
    });
  });

  describe("write_file", () => {
    it("creates parent directories automatically and writes UTF-8 content", async () => {
      const writeFile = findTool(tools, "write_file");
      const relPath = "nested/deep/dir/output.txt";
      const expectedResolved = path.resolve(tempDir, relPath);

      const result = await writeFile.executeRaw({
        path: relPath,
        content: "hello nested world\n",
      });

      expect(result).toBe(`Wrote ${expectedResolved}`);
      const onDisk = await fs.readFile(expectedResolved, "utf8");
      expect(onDisk).toBe("hello nested world\n");
    });

    it("overwrites existing files", async () => {
      const writeFile = findTool(tools, "write_file");
      const target = path.resolve(tempDir, "file.txt");

      await writeFile.executeRaw({ path: "file.txt", content: "v1" });
      const result = await writeFile.executeRaw({
        path: "file.txt",
        content: "v2",
      });

      expect(result).toBe(`Wrote ${target}`);
      expect(await fs.readFile(target, "utf8")).toBe("v2");
    });

    it("validates arguments via Zod schema", async () => {
      const writeFile = findTool(tools, "write_file");
      const res = await writeFile.executeRaw({ path: "", content: "x" });
      expect(res).toContain('Validation error in tool "write_file"');
    });
  });

  describe("shell", () => {
    it("executes commands in workspaceDir and returns stdout", async () => {
      const shell = findTool(tools, "shell");
      const result = await shell.executeRaw({ command: "pwd" });

      const realTempDir = await fs.realpath(tempDir);
      expect(result.trim()).toBe(realTempDir);
    });

    it("returns combined stdout and stderr", async () => {
      const shell = findTool(tools, "shell");
      const result = await shell.executeRaw({
        command: "printf 'out-msg\n' && printf 'err-msg\n' >&2",
      });

      expect(result).toContain("out-msg");
      expect(result).toContain("err-msg");
    });

    it("returns '(no output)' when command produces no output", async () => {
      const shell = findTool(tools, "shell");
      const result = await shell.executeRaw({ command: "true" });

      expect(result).toBe("(no output)");
    });

    it("returns combined output when command exits with non-zero status", async () => {
      const shell = findTool(tools, "shell");
      const result = await shell.executeRaw({
        command: "printf 'boom-err\n' >&2; exit 2",
      });

      expect(result).toContain("boom-err");
    });

    it("validates arguments via Zod schema", async () => {
      const shell = findTool(tools, "shell");
      const res = await shell.executeRaw({ command: "" });
      expect(res).toContain('Validation error in tool "shell"');
    });
  });
});
