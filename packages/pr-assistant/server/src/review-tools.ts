import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import {
  PathJail,
  defineTool,
  type AnyToolDefinition,
} from "@self-evolving/core";
import {
  ChecklistStateSchema,
  DiagramStateSchema,
  type SelfModStatus,
} from "@self-evolving/pr-assistant-shared";
import type { PullRequestInfo, SessionEventBus } from "./types.js";

export interface ReviewToolsOptions {
  sessionId: string;
  eventBus: SessionEventBus;
  getPullRequest: () => PullRequestInfo | null | Promise<PullRequestInfo | null>;
}

function extractFileDiffSection(fullDiff: string, filePath: string): string | null {
  const normalizedTarget = filePath.replace(/^\/+/, "");
  const sections = fullDiff.split(/^diff --git /m).filter(Boolean);
  for (const section of sections) {
    const fullSection = `diff --git ${section}`;
    const firstLine = fullSection.split("\n", 1)[0] ?? "";
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(firstLine);
    if (match && (match[1] === normalizedTarget || match[2] === normalizedTarget)) {
      return fullSection.trimEnd();
    }
  }
  return null;
}

/**
 * Creates the PR review toolset (`update_diagram`, `update_checklist`, `inspect_diff`).
 */
export function createReviewTools(options: ReviewToolsOptions): AnyToolDefinition[] {
  const { sessionId, eventBus, getPullRequest } = options;

  const updateDiagramTool = defineTool({
    name: "update_diagram",
    description:
      "Update the interactive architecture diagram for the current PR review session.",
    schema: DiagramStateSchema,
    capability: "read-only",
    async execute(diagram) {
      eventBus.publish(sessionId, {
        type: "diagram_update",
        diagram,
      });
      return `Updated diagram "${diagram.title}" with ${diagram.nodes.length} node(s) and ${diagram.edges.length} edge(s).`;
    },
  });

  const updateChecklistTool = defineTool({
    name: "update_checklist",
    description:
      "Update the PR review checklist items and statuses for the current session.",
    schema: ChecklistStateSchema,
    capability: "read-only",
    async execute(checklist) {
      eventBus.publish(sessionId, {
        type: "checklist_update",
        checklist,
      });
      return `Updated checklist with ${checklist.items.length} item(s).`;
    },
  });

  const inspectDiffTool = defineTool({
    name: "inspect_diff",
    description:
      "Inspect the unified git diff for the active pull request, optionally filtered to a single filePath.",
    schema: z.object({
      filePath: z
        .string()
        .min(1)
        .optional()
        .describe("Optional repository-relative file path to filter the diff."),
    }),
    capability: "read-only",
    async execute({ filePath }) {
      const pr = await getPullRequest();
      if (!pr) {
        return "No pull request is loaded for this session.";
      }

      if (!filePath) {
        return pr.diff.trim().length > 0
          ? pr.diff
          : `PR #${pr.number} has an empty diff.`;
      }

      const section = extractFileDiffSection(pr.diff, filePath);
      if (section) {
        return section;
      }

      const matchedFile = pr.files.find((f) => f.filename === filePath);
      if (matchedFile?.patch) {
        return `File: ${matchedFile.filename} (${matchedFile.status})\n${matchedFile.patch}`;
      }

      return `No diff found for file "${filePath}" in PR #${pr.number}.`;
    },
  });

  return [updateDiagramTool, updateChecklistTool, inspectDiffTool];
}

export type SelfModGuardErrorCode =
  | "CONFIRMATION_REQUIRED"
  | "SELF_MOD_DISABLED";

export class SelfModGuardError extends Error {
  readonly code: SelfModGuardErrorCode;

  constructor(code: SelfModGuardErrorCode, message: string) {
    super(message);
    this.name = "SelfModGuardError";
    this.code = code;
  }
}

export interface SelfModControllerOptions {
  sessionId: string;
  eventBus: SessionEventBus;
}

/**
 * SEC-2: Explicit Self-Mod Confirmation Guard.
 * PR-review sessions start with self-mod disabled and cannot autonomously
 * pivot into self-mod mode without explicit user confirmation (`confirmed === true`).
 */
export class SelfModController {
  private readonly sessionId: string;
  private readonly eventBus: SessionEventBus;
  private enabled = false;
  private status: SelfModStatus = "idle";

  constructor(options: SelfModControllerOptions) {
    this.sessionId = options.sessionId;
    this.eventBus = options.eventBus;
  }

  isSelfModEnabled(): boolean {
    return this.enabled;
  }

  getStatus(): SelfModStatus {
    return this.status;
  }

  enableSelfMod(options: { confirmed: boolean; detail?: string }): void {
    if (options.confirmed !== true) {
      throw new SelfModGuardError(
        "CONFIRMATION_REQUIRED",
        "Explicit user confirmation (confirmed: true) is required to enable self-modification mode."
      );
    }

    this.enabled = true;
    this.status = "idle";
    this.publishStatus(options.detail);
  }

  disableSelfMod(detail?: string): void {
    this.enabled = false;
    this.status = "idle";
    this.publishStatus(detail);
  }

  setStatus(status: SelfModStatus, detail?: string): void {
    this.status = status;
    this.publishStatus(detail);
  }

  private publishStatus(detail?: string): void {
    this.eventBus.publish(this.sessionId, {
      type: "self_mod_status",
      enabled: this.enabled,
      status: this.status,
      ...(detail !== undefined ? { detail } : {}),
    });
  }
}

export interface SelfModToolsOptions {
  controller: SelfModController;
  appSourceDir: string;
  pathJail?: PathJail;
}

/**
 * Creates the guarded self-modification tools (`write_app_file`).
 * Enforces both SEC-2 (`controller.isSelfModEnabled()`) and `PathJail` scoped to `appSourceDir`.
 */
export function createSelfModTools(options: SelfModToolsOptions): AnyToolDefinition[] {
  const { controller, appSourceDir } = options;
  const jail = options.pathJail ?? new PathJail(appSourceDir);

  const writeAppFileTool = defineTool({
    name: "write_app_file",
    description:
      "Write a file inside the PR Assistant application source directory (requires explicit self-mod mode confirmation).",
    schema: z.object({
      path: z
        .string()
        .min(1)
        .describe("Relative path within the application source directory."),
      content: z.string().describe("Full file contents to write."),
    }),
    capability: "workspace-write",
    async execute({ path: targetPath, content }) {
      if (!controller.isSelfModEnabled()) {
        throw new SelfModGuardError(
          "SELF_MOD_DISABLED",
          "Self-modification is disabled for this session. Explicit user confirmation is required before writing app files."
        );
      }

      const resolvedPath = await jail.resolveWrite(targetPath);
      await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
      await fs.writeFile(resolvedPath, content, "utf-8");

      return `Wrote ${content.length} bytes to ${targetPath}.`;
    },
  });

  return [writeAppFileTool];
}
