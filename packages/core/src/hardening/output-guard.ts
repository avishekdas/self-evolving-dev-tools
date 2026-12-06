import * as fs from "node:fs/promises";
import * as path from "node:path";

export interface OutputGuardOptions {
  workspaceDir: string;
  maxChars?: number;
  headLines?: number;
  tailLines?: number;
  spillDir?: string;
}

export interface GuardedOutput {
  content: string;
  spilled: boolean;
  spillPath?: string;
  relativeSpillPath?: string;
  totalChars: number;
  totalLines: number;
}

const DEFAULT_MAX_CHARS = 12_000;
const DEFAULT_HEAD_LINES = 100;
const DEFAULT_TAIL_LINES = 100;
const DEFAULT_SPILL_DIR = ".agent-tmp";

function sanitizeToolCallId(toolCallId: string): string {
  const sanitized = toolCallId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
  return sanitized.length > 0 ? sanitized : "unknown";
}

function normalizeSpillDir(spillDir: string): string {
  const normalized = spillDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return normalized.length > 0 ? normalized : DEFAULT_SPILL_DIR;
}

export class OutputGuard {
  private readonly workspaceDir: string;
  private readonly maxChars: number;
  private readonly headLines: number;
  private readonly tailLines: number;
  private readonly spillDir: string;

  constructor(options: OutputGuardOptions) {
    this.workspaceDir = options.workspaceDir;
    this.maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
    this.headLines = options.headLines ?? DEFAULT_HEAD_LINES;
    this.tailLines = options.tailLines ?? DEFAULT_TAIL_LINES;
    this.spillDir = normalizeSpillDir(options.spillDir ?? DEFAULT_SPILL_DIR);
  }

  async guard(toolCallId: string, output: string): Promise<GuardedOutput> {
    const totalChars = output.length;
    const lines = totalChars === 0 ? [] : output.split("\n");
    const totalLines = lines.length;

    if (totalChars <= this.maxChars) {
      return {
        content: output,
        spilled: false,
        totalChars,
        totalLines,
      };
    }

    const safeId = sanitizeToolCallId(toolCallId);
    const fileName = `tool-${safeId}.log`;
    const spillDirectoryPath = path.join(this.workspaceDir, this.spillDir);
    const spillPath = path.join(spillDirectoryPath, fileName);
    const relativeSpillPath = path.posix.join(this.spillDir, fileName);

    await fs.mkdir(spillDirectoryPath, { recursive: true });
    await fs.writeFile(spillPath, output, "utf8");

    const content = this.buildPreview(
      output,
      lines,
      totalChars,
      totalLines,
      relativeSpillPath
    );

    return {
      content,
      spilled: true,
      spillPath,
      relativeSpillPath,
      totalChars,
      totalLines,
    };
  }

  private buildPreview(
    output: string,
    lines: readonly string[],
    totalChars: number,
    totalLines: number,
    relativeSpillPath: string
  ): string {
    const footer =
      `[Output truncated: full output (${totalChars} chars, ${totalLines} lines) saved to "${relativeSpillPath}". ` +
      `Use read_file with path: "${relativeSpillPath}", startLine, and endLine to inspect specific ranges.]`;

    const overheadReserve = footer.length + 96;
    const bodyBudget = Math.max(120, this.maxChars - overheadReserve);
    const headBudget = Math.floor(bodyBudget / 2);
    const tailBudget = bodyBudget - headBudget;

    if (lines.length > this.headLines + this.tailLines) {
      let headPart = lines.slice(0, this.headLines).join("\n");
      let tailPart = lines.slice(lines.length - this.tailLines).join("\n");
      const omittedLines = lines.length - this.headLines - this.tailLines;

      if (headPart.length > headBudget) {
        headPart = headPart.slice(0, headBudget);
      }
      if (tailPart.length > tailBudget) {
        tailPart = tailPart.slice(tailPart.length - tailBudget);
      }

      const omittedChars = Math.max(0, totalChars - headPart.length - tailPart.length);
      const marker = `... [omitted ${omittedLines} lines / ${omittedChars} chars] ...`;
      return `${headPart}\n${marker}\n${tailPart}\n\n${footer}`;
    }

    const headPart = output.slice(0, headBudget);
    const tailStart = Math.max(headPart.length, totalChars - tailBudget);
    const tailPart = output.slice(tailStart);
    const omittedChars = Math.max(0, totalChars - headPart.length - tailPart.length);
    const marker = `... [omitted ${omittedChars} chars] ...`;
    return `${headPart}\n${marker}\n${tailPart}\n\n${footer}`;
  }
}

export async function guardToolOutput(
  toolCallId: string,
  output: string,
  options: OutputGuardOptions
): Promise<GuardedOutput> {
  const guard = new OutputGuard(options);
  return guard.guard(toolCallId, output);
}
