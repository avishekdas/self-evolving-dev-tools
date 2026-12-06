import { exec } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  defineTool,
  type AnyToolDefinition,
  type ApprovalGate,
  type PathJail,
} from "@self-evolving/core";
import type { PolicyCommandRunner } from "../hardening/command-policy.js";
import type { FileLockTracker } from "../hardening/file-locks.js";

const execAsync = promisify(exec);

export interface CoreToolsOptions {
  pathJail?: PathJail;
  fileLocks?: FileLockTracker;
  approvalGate?: ApprovalGate;
  commandRunner?: PolicyCommandRunner;
  requireReadBeforeWrite?: boolean;
}

function formatCommandOutput(stdout?: string, stderr?: string): string {
  const parts = [stdout, stderr]
    .map((part) => (part ?? "").trimEnd())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join("\n") : "(no output)";
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

/**
 * Creates the core workspace tools (`read_file`, `write_file`, `shell`)
 * bound to a given `workspaceDir`. When `options` are provided, enforces
 * Phase B hardening (PathJail, FileLockTracker, ApprovalGate, PolicyCommandRunner).
 */
export function createCoreTools(
  workspaceDir: string,
  options?: CoreToolsOptions
): AnyToolDefinition[] {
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
      let resolvedPath: string;
      try {
        resolvedPath = options?.pathJail
          ? await options.pathJail.resolveRead(filePath)
          : path.resolve(workspaceDir, filePath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code = err && typeof err === "object" && "code" in err ? `[${String(err.code)}] ` : "";
        return `Error reading file "${filePath}": ${code}${message}`;
      }

      let content: string;
      try {
        if (options?.fileLocks) {
          const readRes = await options.fileLocks.recordRead(resolvedPath);
          if (!readRes.exists) {
            return `Error reading file "${filePath}": ENOENT: no such file or directory`;
          }
          content = readRes.content ?? "";
        } else {
          content = await fs.readFile(resolvedPath, "utf8");
        }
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
      let resolvedPath: string;
      try {
        resolvedPath = options?.pathJail
          ? await options.pathJail.resolveWrite(filePath)
          : path.resolve(workspaceDir, filePath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code = err && typeof err === "object" && "code" in err ? `[${String(err.code)}] ` : "";
        return `Error writing file "${filePath}": ${code}${message}`;
      }

      if (options?.approvalGate) {
        const exists = await fileExists(resolvedPath);
        const decision = await options.approvalGate.requestApproval({
          toolName: "write_file",
          action: exists ? "overwrite_file" : "create_file",
          args: { path: filePath, bytes: content.length },
          riskLevel: exists ? "medium" : "medium",
          summary: exists ? `Overwrite existing file ${filePath}` : `Create new file ${filePath}`,
        });
        if (!decision.approved) {
          return `Error writing file "${filePath}": Approval denied (${decision.reason ?? "denied"})`;
        }
      }

      try {
        await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
        if (options?.fileLocks) {
          await options.fileLocks.writeLocked(resolvedPath, content, {
            requireRead: options.requireReadBeforeWrite ?? true,
          });
        } else {
          await fs.writeFile(resolvedPath, content, "utf8");
        }
        return `Wrote ${resolvedPath}`;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code = err && typeof err === "object" && "code" in err ? `[${String(err.code)}] ` : "";
        return `Error writing file "${filePath}": ${code}${message}`;
      }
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
      if (options?.commandRunner) {
        try {
          const result = await options.commandRunner.run(command, {
            cwd: workspaceDir,
          });
          return formatCommandOutput(result.stdout, result.stderr);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const code =
            err && typeof err === "object" && "code" in err ? `[${String(err.code)}] ` : "";
          return `Error executing command "${command}": ${code}${message}`;
        }
      }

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
