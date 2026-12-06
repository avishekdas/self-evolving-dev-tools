import * as fs from "node:fs/promises";
import * as path from "node:path";

export type PathJailErrorCode =
  | "OUTSIDE_WORKSPACE"
  | "SYMLINK_ESCAPE"
  | "DANGLING_SYMLINK"
  | "PROTECTED_PATH"
  | "INVALID_PATH";

export type PathAccessMode = "read" | "write";

export interface PathJailOptions {
  /** Additional relative path prefixes or RegExps blocked on write. */
  protectedWritePatterns?: ReadonlyArray<string | RegExp>;
  /** Memory filename blocked from direct file writes (defaults to "memories.txt"). */
  memoryFileName?: string;
}

export class PathJailError extends Error {
  readonly code: PathJailErrorCode;
  readonly targetPath: string;

  constructor(code: PathJailErrorCode, targetPath: string, message: string) {
    super(message);
    this.name = "PathJailError";
    this.code = code;
    this.targetPath = targetPath;
  }
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  if (rel === "") {
    return true;
  }
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function toPosixRelative(root: string, target: string): string {
  const rel = path.relative(root, target);
  return rel.split(path.sep).join("/");
}

export class PathJail {
  private readonly rawWorkspaceRoot: string;
  private canonicalRootPromise: Promise<string> | null = null;
  private readonly memoryFileName: string;
  private readonly protectedWritePatterns: ReadonlyArray<string | RegExp>;

  constructor(workspaceRoot: string, options: PathJailOptions = {}) {
    if (!workspaceRoot || workspaceRoot.includes("\0")) {
      throw new PathJailError("INVALID_PATH", workspaceRoot, "Workspace root must be a valid non-empty path.");
    }
    this.rawWorkspaceRoot = path.resolve(workspaceRoot);
    this.memoryFileName = options.memoryFileName ?? "memories.txt";
    this.protectedWritePatterns = options.protectedWritePatterns ?? [];
  }

  async getWorkspaceRoot(): Promise<string> {
    if (!this.canonicalRootPromise) {
      this.canonicalRootPromise = fs.realpath(this.rawWorkspaceRoot);
    }
    return this.canonicalRootPromise;
  }

  async resolveRead(targetPath: string): Promise<string> {
    return this.resolve(targetPath, "read");
  }

  async resolveWrite(targetPath: string): Promise<string> {
    return this.resolve(targetPath, "write");
  }

  async resolve(targetPath: string, mode: PathAccessMode): Promise<string> {
    if (typeof targetPath !== "string" || targetPath.trim() === "" || targetPath.includes("\0")) {
      throw new PathJailError("INVALID_PATH", String(targetPath), "Target path is empty or contains null bytes.");
    }

    const canonicalRoot = await this.getWorkspaceRoot();
    const requestedRel = this.computeInitialRelativePath(targetPath, canonicalRoot);

    const segments = requestedRel === "" ? [] : requestedRel.split(path.sep).filter(Boolean);

    let current = canonicalRoot;
    let deepestExisting = canonicalRoot;
    let missingStartIndex = -1;

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      const next = path.join(current, seg);

      if (missingStartIndex !== -1) {
        current = next;
        continue;
      }

      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(next);
      } catch (err) {
        if (isErrnoException(err) && err.code === "ENOENT") {
          missingStartIndex = i;
          current = next;
          continue;
        }
        throw err;
      }

      if (stat.isSymbolicLink()) {
        let resolvedLink: string;
        try {
          resolvedLink = await fs.realpath(next);
        } catch (err) {
          if (isErrnoException(err) && err.code === "ENOENT") {
            throw new PathJailError(
              "DANGLING_SYMLINK",
              targetPath,
              `Dangling symlink rejected at "${toPosixRelative(canonicalRoot, next)}".`,
            );
          }
          if (isErrnoException(err) && err.code === "ELOOP") {
            throw new PathJailError(
              "INVALID_PATH",
              targetPath,
              `Symlink loop detected at "${toPosixRelative(canonicalRoot, next)}".`,
            );
          }
          throw err;
        }

        if (!isWithinRoot(canonicalRoot, resolvedLink)) {
          throw new PathJailError(
            "SYMLINK_ESCAPE",
            targetPath,
            `Symlink "${toPosixRelative(canonicalRoot, next)}" resolves outside the workspace root.`,
          );
        }

        current = resolvedLink;
        deepestExisting = resolvedLink;
      } else {
        current = next;
        deepestExisting = next;
      }
    }

    // Authoritative canonical boundary check on deepest existing ancestor (or full path)
    const verifiedDeepest = await fs.realpath(deepestExisting);
    if (!isWithinRoot(canonicalRoot, verifiedDeepest)) {
      throw new PathJailError(
        "SYMLINK_ESCAPE",
        targetPath,
        `Resolved path "${targetPath}" escapes the workspace root.`,
      );
    }

    const finalPath =
      missingStartIndex === -1
        ? verifiedDeepest
        : path.join(verifiedDeepest, ...segments.slice(missingStartIndex));

    if (!isWithinRoot(canonicalRoot, finalPath)) {
      throw new PathJailError(
        "OUTSIDE_WORKSPACE",
        targetPath,
        `Target path "${targetPath}" resolves outside the workspace root.`,
      );
    }

    if (mode === "write") {
      const requestedPosix = requestedRel.split(path.sep).join("/");
      const finalPosix = toPosixRelative(canonicalRoot, finalPath);

      if (this.isProtectedWritePath(requestedPosix) || this.isProtectedWritePath(finalPosix)) {
        throw new PathJailError(
          "PROTECTED_PATH",
          targetPath,
          `Write access to protected path "${finalPosix || requestedPosix}" is denied.`,
        );
      }
    }

    return finalPath;
  }

  private computeInitialRelativePath(targetPath: string, canonicalRoot: string): string {
    if (path.isAbsolute(targetPath)) {
      const normalized = path.resolve(targetPath);
      if (isWithinRoot(canonicalRoot, normalized)) {
        return path.relative(canonicalRoot, normalized);
      }
      if (this.rawWorkspaceRoot !== canonicalRoot && isWithinRoot(this.rawWorkspaceRoot, normalized)) {
        return path.relative(this.rawWorkspaceRoot, normalized);
      }
      throw new PathJailError(
        "OUTSIDE_WORKSPACE",
        targetPath,
        `Absolute path "${targetPath}" is outside the workspace root.`,
      );
    }

    const resolved = path.resolve(canonicalRoot, targetPath);
    if (!isWithinRoot(canonicalRoot, resolved)) {
      throw new PathJailError(
        "OUTSIDE_WORKSPACE",
        targetPath,
        `Relative path "${targetPath}" escapes the workspace root.`,
      );
    }
    return path.relative(canonicalRoot, resolved);
  }

  private isProtectedWritePath(posixRelPath: string): boolean {
    if (!posixRelPath || posixRelPath === ".") {
      return false;
    }

    const normalized = posixRelPath.replace(/^\/+|\/+$/g, "");
    const parts = normalized.split("/");
    const baseName = parts[parts.length - 1] ?? "";

    // .git or .git/**
    if (parts.includes(".git")) {
      return true;
    }

    // .agent-sessions or .agent-sessions/**
    if (parts.includes(".agent-sessions")) {
      return true;
    }

    // .env or .env.*
    if (baseName === ".env" || baseName.startsWith(".env.")) {
      return true;
    }

    // Direct writes to memories.txt (or configured memoryFileName)
    const normalizedMemory = this.memoryFileName.replace(/^\/+|\/+$/g, "");
    if (normalizedMemory.includes("/")) {
      if (normalized === normalizedMemory || normalized.startsWith(`${normalizedMemory}/`)) {
        return true;
      }
    } else if (baseName === normalizedMemory) {
      return true;
    }

    // Custom patterns
    for (const pattern of this.protectedWritePatterns) {
      if (typeof pattern === "string") {
        const cleanPattern = pattern.replace(/^\/+|\/+$/g, "");
        if (normalized === cleanPattern || normalized.startsWith(`${cleanPattern}/`)) {
          return true;
        }
      } else if (pattern.test(normalized)) {
        return true;
      }
    }

    return false;
  }
}
