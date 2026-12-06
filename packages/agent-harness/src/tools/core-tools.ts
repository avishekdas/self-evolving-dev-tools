import { exec } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { defineTool, type AnyToolDefinition } from "@self-evolving/core";

const execAsync = promisify(exec);

function formatCommandOutput(stdout?: string, stderr?: string): string {
  const parts = [stdout, stderr]
    .map((part) => (part ?? "").trimEnd())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join("\n") : "(no output)";
}

/**
 * Creates the core workspace tools (`read_file`, `write_file`, `shell`)
 * bound to a given `workspaceDir`.
 */
export function createCoreTools(workspaceDir: string): AnyToolDefinition[] {
  const readFileTool = defineTool({
    name: "read_file",
    description:
      "Read a UTF-8 file relative to the workspace directory. When startLine or endLine (1-based inclusive) is provided, returns only that slice with '<lineNumber>: <line>' prefixes.",
    capability: "read-only",
    schema: z.object({
      path: z.string().min(1),
      startLine: z.number().int().positive().optional(),
      endLine: z.number().int().positive().optional(),
    }),
    async execute({ path: filePath, startLine, endLine }) {
      const resolvedPath = path.resolve(workspaceDir, filePath);
      let content: string;
      try {
        content = await fs.readFile(resolvedPath, "utf8");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return `Error reading file "${filePath}": ${message}`;
      }

      if (startLine === undefined && endLine === undefined) {
        return content;
      }

      const lines = content.split(/\r?\n/);
      const start = startLine ?? 1;
      const end = endLine ?? lines.length;

      if (start > end) {
        return `Invalid line range: startLine (${start}) must be <= endLine (${end})`;
      }

      return lines
        .slice(start - 1, end)
        .map((line, index) => `${start + index}: ${line}`)
        .join("\n");
    },
  });

  const writeFileTool = defineTool({
    name: "write_file",
    description:
      "Write UTF-8 content to a file relative to the workspace directory, creating parent directories automatically.",
    capability: "workspace-write",
    schema: z.object({
      path: z.string().min(1),
      content: z.string(),
    }),
    async execute({ path: filePath, content }) {
      const resolvedPath = path.resolve(workspaceDir, filePath);
      await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
      await fs.writeFile(resolvedPath, content, "utf8");
      return `Wrote ${resolvedPath}`;
    },
  });

  const shellTool = defineTool({
    name: "shell",
    description:
      "Execute a shell command in the workspace directory and return combined stdout and stderr.",
    capability: "workspace-write",
    schema: z.object({
      command: z.string().min(1),
    }),
    async execute({ command }) {
      try {
        const { stdout, stderr } = await execAsync(command, {
          cwd: workspaceDir,
        });
        return formatCommandOutput(stdout, stderr);
      } catch (err) {
        if (err && typeof err === "object") {
          const execErr = err as {
            stdout?: string;
            stderr?: string;
            message?: string;
          };
          const combined = formatCommandOutput(execErr.stdout, execErr.stderr);
          if (combined !== "(no output)") {
            return combined;
          }
          if (typeof execErr.message === "string" && execErr.message.length > 0) {
            return execErr.message;
          }
        }
        return String(err);
      }
    },
  });

  return [readFileTool, writeFileTool, shellTool];
}
