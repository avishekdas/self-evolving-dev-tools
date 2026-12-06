import { execFile as nodeExecFile } from "node:child_process";

export type CommandMode = "read-only" | "workspace-write" | "denied";

export interface CommandClassification {
  mode: CommandMode;
  binary?: string;
  args?: string[];
  reason?: string;
}

export interface CommandExecutionOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CommandExecutionResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  mode: "read-only" | "workspace-write";
  sandboxed?: boolean;
}

export interface CommandExecutor {
  execute(command: string, options: CommandExecutionOptions): Promise<CommandExecutionResult>;
}

export interface ExecFileRunnerOptions {
  cwd: string;
  env: Record<string, string>;
  timeout?: number;
  signal?: AbortSignal;
}

export interface ExecFileRunnerResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type ExecFileRunner = (
  file: string,
  args: ReadonlyArray<string>,
  options: ExecFileRunnerOptions,
) => Promise<ExecFileRunnerResult>;

export interface SanitizedEnvOptions {
  homeDir?: string;
  extraAllowlist?: ReadonlyArray<string>;
}

export interface ApprovalGateLike {
  requestApproval(request: {
    toolName: string;
    action: "create_file" | "overwrite_file" | "shell_write" | "store_memory" | "custom";
    args: Record<string, unknown>;
    riskLevel: "low" | "medium" | "high";
    summary?: string;
  }): Promise<{ approved: boolean; reason?: string }>;
}

export type CommandPolicyErrorCode = "COMMAND_DENIED" | "APPROVAL_DENIED";

export class CommandPolicyError extends Error {
  readonly code: CommandPolicyErrorCode;
  readonly command: string;

  constructor(code: CommandPolicyErrorCode, command: string, message: string) {
    super(message);
    this.name = "CommandPolicyError";
    this.code = code;
    this.command = command;
  }
}

export const DEFAULT_ENV_ALLOWLIST = ["PATH", "LANG", "LC_ALL", "TERM", "TZ", "TMPDIR"] as const;

export const READ_ONLY_BINARIES = new Set<string>([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "pwd",
  "echo",
  "grep",
  "rg",
  "find",
  "git",
  "node",
  "which",
  "stat",
  "file",
  "diff",
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set<string>([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "blame",
  "tag",
]);

const DENIED_GIT_FLAGS = new Set<string>([
  "-c",
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--upload-pack",
  "--ext-diff",
]);

const DENIED_GIT_BRANCH_FLAGS = new Set<string>([
  "-d",
  "-D",
  "-m",
  "-M",
  "-c",
  "-C",
  "--delete",
  "--move",
  "--copy",
  "--edit-description",
  "--set-upstream-to",
  "--unset-upstream",
]);

const DENIED_GIT_TAG_FLAGS = new Set<string>([
  "-d",
  "--delete",
  "-a",
  "--annotate",
  "-s",
  "--sign",
  "-u",
  "--local-user",
  "-f",
  "--force",
  "-m",
]);

const DENIED_FIND_FLAGS = new Set<string>([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprintf",
  "-fls",
  "-fprint0",
]);

const DENIED_COMMAND_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /(?:^|[;&|]\s*)sudo(?:\s|$)/, reason: "Privilege escalation via sudo is denied." },
  { pattern: /(?:^|[;&|]\s*)su(?:\s|$)/, reason: "Privilege escalation via su is denied." },
  { pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(?:\s|$)/, reason: "Destructive root filesystem deletion is denied." },
  { pattern: /\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+\/(?:\s|$)/, reason: "Destructive root filesystem deletion is denied." },
  { pattern: /\bmkfs(?:\.[a-z0-9]+)?\b/, reason: "Filesystem formatting command is denied." },
  { pattern: /\bdd\b.*\bof=\/dev\//, reason: "Raw block device write via dd is denied." },
  { pattern: /:\(\)\s*\{\s*:\|:&\s*\}\s*;\s*:/, reason: "Fork bomb pattern is denied." },
];

export type TokenizeResult =
  | { ok: true; tokens: string[] }
  | { ok: false; reason: string };

/**
 * Tokenizes a simple single-command string into [binary, ...args] while rejecting
 * unquoted shell metacharacters, chaining, redirections, and command substitutions.
 */
export function tokenizeCommand(command: string): TokenizeResult {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && next !== undefined) {
        current += next;
        i += 1;
      } else if (ch === "`") {
        return { ok: false, reason: "Backtick command substitution is not allowed in read-only mode." };
      } else if (ch === "$" && next === "(") {
        return { ok: false, reason: "Command substitution $() is not allowed in read-only mode." };
      } else {
        current += ch;
      }
      continue;
    }

    // Outside quotes
    if (ch === "\n" || ch === "\r") {
      return { ok: false, reason: "Multi-line commands are not allowed in read-only mode." };
    }
    if (ch === ";") {
      return { ok: false, reason: "Command chaining ';' is not allowed in read-only mode." };
    }
    if (ch === "|") {
      return { ok: false, reason: "Pipes or '||' are not allowed in read-only mode." };
    }
    if (ch === "&") {
      return { ok: false, reason: "Backgrounding '&' or '&&' is not allowed in read-only mode." };
    }
    if (ch === ">" || ch === "<") {
      return { ok: false, reason: "Shell I/O redirection is not allowed in read-only mode." };
    }
    if (ch === "`") {
      return { ok: false, reason: "Backtick command substitution is not allowed in read-only mode." };
    }
    if (ch === "$" && next === "(") {
      return { ok: false, reason: "Command substitution $() is not allowed in read-only mode." };
    }

    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "\\" && next !== undefined) {
      current += next;
      inToken = true;
      i += 1;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return { ok: false, reason: "Unclosed quote in command." };
  }

  if (inToken) {
    tokens.push(current);
  }

  if (tokens.length === 0) {
    return { ok: false, reason: "Command is empty." };
  }

  return { ok: true, tokens };
}

function validateGitReadOnly(args: ReadonlyArray<string>): string | null {
  let subcommand: string | null = null;
  const subcommandArgs: string[] = [];

  for (const arg of args) {
    const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;

    if (DENIED_GIT_FLAGS.has(flagName) || (arg.startsWith("-c") && arg.length > 2 && subcommand === null)) {
      return `Git flag "${flagName}" is not permitted in read-only mode.`;
    }

    if (subcommand === null) {
      if (arg.startsWith("-")) {
        // Allow benign global flags like --no-pager or -P before subcommand
        if (arg !== "--no-pager" && arg !== "-P" && arg !== "--version" && arg !== "-v") {
          return `Global git flag "${arg}" is not permitted in read-only mode.`;
        }
        continue;
      }
      subcommand = arg;
    } else {
      subcommandArgs.push(arg);
    }
  }

  if (subcommand === null) {
    // Only allow `git --version` / `git -v` without a subcommand
    if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
      return null;
    }
    return "Git subcommand is required for read-only classification.";
  }

  if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
    return `Git subcommand "${subcommand}" is not in the read-only allowlist.`;
  }

  if (subcommand === "branch") {
    for (const arg of subcommandArgs) {
      const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (DENIED_GIT_BRANCH_FLAGS.has(flagName)) {
        return `Mutating git branch flag "${flagName}" is not permitted in read-only mode.`;
      }
    }
  }

  if (subcommand === "tag") {
    for (const arg of subcommandArgs) {
      const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (DENIED_GIT_TAG_FLAGS.has(flagName)) {
        return `Mutating git tag flag "${flagName}" is not permitted in read-only mode.`;
      }
    }
  }

  return null;
}

function validateFindReadOnly(args: ReadonlyArray<string>): string | null {
  for (const arg of args) {
    if (DENIED_FIND_FLAGS.has(arg.toLowerCase())) {
      return `Find action "${arg}" is not permitted in read-only mode.`;
    }
  }
  return null;
}

function validateNodeReadOnly(args: ReadonlyArray<string>): string | null {
  if (args.length === 1 && (args[0] === "-v" || args[0] === "--version")) {
    return null;
  }
  return "Only 'node -v' or 'node --version' is permitted in read-only mode.";
}

function validateSearchReadOnly(binary: string, args: ReadonlyArray<string>): string | null {
  for (const arg of args) {
    if (arg === "--pre" || arg.startsWith("--pre=")) {
      return `${binary} flag "--pre" executes external commands and is not permitted in read-only mode.`;
    }
  }
  return null;
}

export function classifyCommand(command: string): CommandClassification {
  const trimmed = command.trim();
  if (trimmed === "") {
    return { mode: "denied", reason: "Empty command is denied." };
  }

  for (const { pattern, reason } of DENIED_COMMAND_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { mode: "denied", reason };
    }
  }

  const tokenized = tokenizeCommand(trimmed);
  if (!tokenized.ok) {
    return {
      mode: "workspace-write",
      reason: tokenized.reason,
    };
  }

  const [binary, ...args] = tokenized.tokens;
  if (!binary) {
    return { mode: "denied", reason: "Missing command binary." };
  }

  if (binary.includes("/") || binary.includes("\\")) {
    return {
      mode: "workspace-write",
      binary,
      args,
      reason: `Path-qualified binary "${binary}" requires workspace-write execution.`,
    };
  }

  if (!READ_ONLY_BINARIES.has(binary)) {
    return {
      mode: "workspace-write",
      binary,
      args,
      reason: `Binary "${binary}" is not in the read-only allowlist.`,
    };
  }

  let violation: string | null = null;
  if (binary === "git") {
    violation = validateGitReadOnly(args);
  } else if (binary === "find") {
    violation = validateFindReadOnly(args);
  } else if (binary === "node") {
    violation = validateNodeReadOnly(args);
  } else if (binary === "rg" || binary === "grep") {
    violation = validateSearchReadOnly(binary, args);
  }

  if (violation !== null) {
    return {
      mode: "workspace-write",
      binary,
      args,
      reason: violation,
    };
  }

  return {
    mode: "read-only",
    binary,
    args,
  };
}

export function buildSanitizedEnv(
  sourceEnv: Record<string, string | undefined>,
  options: SanitizedEnvOptions = {},
): Record<string, string> {
  const allowlist = new Set<string>(DEFAULT_ENV_ALLOWLIST);
  if (options.extraAllowlist) {
    for (const key of options.extraAllowlist) {
      allowlist.add(key);
    }
  }

  const sanitized: Record<string, string> = {};
  for (const key of allowlist) {
    const val = sourceEnv[key];
    if (typeof val === "string") {
      sanitized[key] = val;
    }
  }

  if (options.homeDir !== undefined) {
    sanitized.HOME = options.homeDir;
  }

  return sanitized;
}

export const defaultExecFileRunner: ExecFileRunner = (file, args, options) =>
  new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeout,
        signal: options.signal,
        shell: false,
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { code?: number | string };
        if (typeof execErr.code === "number") {
          resolve({
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
            exitCode: execErr.code,
          });
          return;
        }
        reject(err);
      },
    );
  });

export interface RestrictedHostExecutorOptions {
  runner?: ExecFileRunner;
  envOptions?: SanitizedEnvOptions;
  shellPath?: string;
}

export class RestrictedHostExecutor implements CommandExecutor {
  private readonly runner: ExecFileRunner;
  private readonly envOptions: SanitizedEnvOptions;
  private readonly shellPath: string;

  constructor(options: RestrictedHostExecutorOptions = {}) {
    this.runner = options.runner ?? defaultExecFileRunner;
    this.envOptions = options.envOptions ?? {};
    this.shellPath = options.shellPath ?? "/bin/sh";
  }

  async execute(command: string, options: CommandExecutionOptions): Promise<CommandExecutionResult> {
    const sanitizedEnv = buildSanitizedEnv(options.env, this.envOptions);
    const result = await this.runner(this.shellPath, ["-c", command], {
      cwd: options.cwd,
      env: sanitizedEnv,
      timeout: options.timeoutMs,
      signal: options.signal,
    });

    return {
      ...result,
      mode: "workspace-write",
      sandboxed: false,
    };
  }
}

export interface DockerSandboxExecutorOptions {
  image?: string;
  dockerBinary?: string;
  runner?: ExecFileRunner;
  envOptions?: SanitizedEnvOptions;
}

const CONTAINER_SAFE_ENV_KEYS = ["LANG", "LC_ALL", "TERM", "TZ"] as const;

export class DockerSandboxExecutor implements CommandExecutor {
  private readonly image: string;
  private readonly dockerBinary: string;
  private readonly runner: ExecFileRunner;
  private readonly envOptions: SanitizedEnvOptions;

  constructor(options: DockerSandboxExecutorOptions = {}) {
    this.image = options.image ?? "node:24-alpine";
    this.dockerBinary = options.dockerBinary ?? "docker";
    this.runner = options.runner ?? defaultExecFileRunner;
    this.envOptions = options.envOptions ?? {};
  }

  async execute(command: string, options: CommandExecutionOptions): Promise<CommandExecutionResult> {
    const sanitizedHostEnv = buildSanitizedEnv(options.env, this.envOptions);

    const dockerArgs: string[] = [
      "run",
      "--rm",
      "--network=none",
      "--read-only",
      "--tmpfs",
      "/tmp",
      "-v",
      `${options.cwd}:/workspace`,
      "-w",
      "/workspace",
    ];

    for (const key of CONTAINER_SAFE_ENV_KEYS) {
      const value = sanitizedHostEnv[key];
      if (value !== undefined) {
        dockerArgs.push("-e", `${key}=${value}`);
      }
    }

    if (this.envOptions.extraAllowlist) {
      for (const key of this.envOptions.extraAllowlist) {
        const value = sanitizedHostEnv[key];
        if (value !== undefined) {
          dockerArgs.push("-e", `${key}=${value}`);
        }
      }
    }

    dockerArgs.push(this.image, "sh", "-c", command);

    const result = await this.runner(this.dockerBinary, dockerArgs, {
      cwd: options.cwd,
      env: sanitizedHostEnv,
      timeout: options.timeoutMs,
      signal: options.signal,
    });

    return {
      ...result,
      mode: "workspace-write",
      sandboxed: true,
    };
  }
}

export interface PolicyCommandRunnerOptions {
  writeExecutor?: CommandExecutor;
  approvalGate?: ApprovalGateLike;
  readOnlyRunner?: ExecFileRunner;
  envOptions?: SanitizedEnvOptions;
  defaultTimeoutMs?: number;
}

export interface PolicyCommandRunOptions {
  cwd: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class PolicyCommandRunner {
  private readonly writeExecutor: CommandExecutor;
  private readonly approvalGate?: ApprovalGateLike;
  private readonly readOnlyRunner: ExecFileRunner;
  private readonly envOptions: SanitizedEnvOptions;
  private readonly defaultTimeoutMs: number;

  constructor(options: PolicyCommandRunnerOptions = {}) {
    this.envOptions = options.envOptions ?? {};
    this.readOnlyRunner = options.readOnlyRunner ?? defaultExecFileRunner;
    this.writeExecutor = options.writeExecutor ?? new RestrictedHostExecutor({ envOptions: this.envOptions });
    this.approvalGate = options.approvalGate;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
  }

  async run(command: string, options: PolicyCommandRunOptions): Promise<CommandExecutionResult> {
    const classification = classifyCommand(command);

    if (classification.mode === "denied") {
      throw new CommandPolicyError(
        "COMMAND_DENIED",
        command,
        classification.reason ?? "Command is denied by policy.",
      );
    }

    const sanitizedEnv = buildSanitizedEnv(options.env ?? process.env, this.envOptions);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    if (classification.mode === "read-only") {
      const result = await this.readOnlyRunner(classification.binary!, classification.args ?? [], {
        cwd: options.cwd,
        env: sanitizedEnv,
        timeout: timeoutMs,
        signal: options.signal,
      });

      return {
        ...result,
        mode: "read-only",
        sandboxed: false,
      };
    }

    if (this.approvalGate) {
      const decision = await this.approvalGate.requestApproval({
        toolName: "shell",
        action: "shell_write",
        args: { command, cwd: options.cwd },
        riskLevel: "high",
        summary: classification.reason ?? `Execute workspace-write command: ${command}`,
      });

      if (!decision.approved) {
        throw new CommandPolicyError(
          "APPROVAL_DENIED",
          command,
          decision.reason ?? "Workspace-write command was denied by approval gate.",
        );
      }
    }

    return this.writeExecutor.execute(command, {
      cwd: options.cwd,
      env: sanitizedEnv,
      timeoutMs,
      signal: options.signal,
    });
  }
}
