import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildSanitizedEnv,
  classifyCommand,
  CommandPolicyError,
  DockerSandboxExecutor,
  PolicyCommandRunner,
  RestrictedHostExecutor,
  tokenizeCommand,
  type ExecFileRunner,
} from "../src/hardening/command-policy.js";

describe("command-policy", () => {
  describe("tokenizeCommand & classifyCommand", () => {
    it("classifies safe allowlisted read-only commands as read-only with parsed binary and args", () => {
      const cases = [
        { cmd: "ls -la src", binary: "ls", args: ["-la", "src"] },
        { cmd: "cat 'README.md'", binary: "cat", args: ["README.md"] },
        { cmd: "git status --short", binary: "git", args: ["status", "--short"] },
        { cmd: "git log -n 5 --oneline", binary: "git", args: ["log", "-n", "5", "--oneline"] },
        { cmd: "git diff HEAD~1", binary: "git", args: ["diff", "HEAD~1"] },
        { cmd: "git branch -a", binary: "git", args: ["branch", "-a"] },
        { cmd: "git tag --list", binary: "git", args: ["tag", "--list"] },
        { cmd: "find src -name '*.ts'", binary: "find", args: ["src", "-name", "*.ts"] },
        { cmd: "node --version", binary: "node", args: ["--version"] },
        { cmd: "node -v", binary: "node", args: ["-v"] },
        { cmd: 'rg "PathJail" packages/core', binary: "rg", args: ["PathJail", "packages/core"] },
      ];

      for (const { cmd, binary, args } of cases) {
        const result = classifyCommand(cmd);
        expect(result.mode, `expected "${cmd}" to be read-only`).toBe("read-only");
        expect(result.binary).toBe(binary);
        expect(result.args).toEqual(args);
      }
    });

    it("rejects shell metacharacters, chaining, pipes, redirections, and substitution from read-only", () => {
      const dangerousShellCmds = [
        "ls; rm -rf .",
        "ls && echo pwned",
        "ls || echo fallback",
        "cat package.json | grep name",
        "echo $(whoami)",
        "echo `whoami`",
        "echo hi > out.txt",
        "cat < input.txt",
        "ls\nrm -rf .",
        "ls &",
        'echo "$(cat /etc/passwd)"',
      ];

      for (const cmd of dangerousShellCmds) {
        const tok = tokenizeCommand(cmd);
        expect(tok.ok, `expected tokenizer to reject "${cmd}"`).toBe(false);

        const classified = classifyCommand(cmd);
        expect(classified.mode, `expected "${cmd}" not to be read-only`).toBe("workspace-write");
      }
    });

    it("enforces SEC-3 safe-flag validation for git, find, node, and rg/grep", () => {
      const unsafeReadOnlyFlags = [
        "git -c core.sshCommand=evil status",
        "git --config-env=foo=bar status",
        "git --exec-path=/tmp status",
        "git --git-dir=/tmp/.git status",
        "git --work-tree=/tmp status",
        "git diff --ext-diff",
        "git branch -D main",
        "git branch -d feature",
        "git branch -m old new",
        "git tag -d v1.0.0",
        "git push origin main",
        "git commit -m 'msg'",
        "find . -name '*.ts' -exec rm {} +",
        "find . -execdir sh -c 'id' ;",
        "find . -delete",
        "find . -ok rm {} +",
        "find . -fprint out.txt",
        "node -e 'process.exit(0)'",
        "node script.js",
        "rg --pre=sh pattern .",
        "rg --pre sh pattern .",
      ];

      for (const cmd of unsafeReadOnlyFlags) {
        const classified = classifyCommand(cmd);
        expect(classified.mode, `expected "${cmd}" not to be read-only`).not.toBe("read-only");
      }
    });

    it("classifies empty or catastrophic commands as denied", () => {
      expect(classifyCommand("").mode).toBe("denied");
      expect(classifyCommand("   ").mode).toBe("denied");
      expect(classifyCommand("rm -rf /").mode).toBe("denied");
      expect(classifyCommand("sudo ls").mode).toBe("denied");
    });
  });

  describe("buildSanitizedEnv", () => {
    it("copies only allowlisted keys and strips all secrets", () => {
      const dirtyEnv: Record<string, string> = {
        PATH: "/usr/bin:/bin",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        TERM: "xterm-256color",
        TZ: "UTC",
        TMPDIR: "/tmp",
        HOME: "/Users/alice",
        OPENAI_API_KEY: "sk-secret",
        ANTHROPIC_API_KEY: "sk-ant-secret",
        GEMINI_API_KEY: "AIza-secret",
        GITHUB_TOKEN: "ghp_secret",
        AWS_SECRET_ACCESS_KEY: "aws-secret",
        NPM_TOKEN: "npm-secret",
        CUSTOM_SAFE: "allowed-value",
      };

      const scrubbed = buildSanitizedEnv(dirtyEnv, {
        homeDir: "/tmp/sandbox-home",
        extraAllowlist: ["CUSTOM_SAFE"],
      });

      expect(scrubbed).toEqual({
        PATH: "/usr/bin:/bin",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        TERM: "xterm-256color",
        TZ: "UTC",
        TMPDIR: "/tmp",
        HOME: "/tmp/sandbox-home",
        CUSTOM_SAFE: "allowed-value",
      });

      expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
      expect(scrubbed.ANTHROPIC_API_KEY).toBeUndefined();
      expect(scrubbed.GEMINI_API_KEY).toBeUndefined();
      expect(scrubbed.GITHUB_TOKEN).toBeUndefined();
      expect(scrubbed.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(scrubbed.NPM_TOKEN).toBeUndefined();
    });

    it("does not leak host HOME when homeDir is not specified", () => {
      const scrubbed = buildSanitizedEnv({ PATH: "/usr/bin", HOME: "/Users/alice" });
      expect(scrubbed).toEqual({ PATH: "/usr/bin" });
      expect(scrubbed.HOME).toBeUndefined();
    });
  });

  describe("DockerSandboxExecutor", () => {
    it("constructs hardened docker run invocation with --network=none, --read-only, --tmpfs /tmp, and bind mount", async () => {
      const calls: Array<{ file: string; args: ReadonlyArray<string>; env: Record<string, string> }> = [];
      const mockRunner: ExecFileRunner = async (file, args, opts) => {
        calls.push({ file, args, env: opts.env });
        return { stdout: "sandbox ok\n", stderr: "", exitCode: 0 };
      };

      const executor = new DockerSandboxExecutor({
        image: "node:24-alpine",
        runner: mockRunner,
      });

      const result = await executor.execute("npm test", {
        cwd: "/workspace/repo",
        env: {
          PATH: "/usr/bin",
          LANG: "en_US.UTF-8",
          OPENAI_API_KEY: "sk-must-not-leak",
        },
        timeoutMs: 5000,
      });

      expect(result).toEqual({
        stdout: "sandbox ok\n",
        stderr: "",
        exitCode: 0,
        mode: "workspace-write",
        sandboxed: true,
      });

      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      expect(call.file).toBe("docker");
      expect(call.args).toContain("run");
      expect(call.args).toContain("--rm");
      expect(call.args).toContain("--network=none");
      expect(call.args).toContain("--read-only");
      expect(call.args).toContain("--tmpfs");
      expect(call.args).toContain("/tmp");
      expect(call.args).toContain("/workspace/repo:/workspace");
      expect(call.args).toContain("/workspace");
      expect(call.args.slice(-4)).toEqual(["node:24-alpine", "sh", "-c", "npm test"]);
      expect(call.args.join(" ")).not.toContain("OPENAI_API_KEY");
      expect(call.env.OPENAI_API_KEY).toBeUndefined();
    });
  });

  describe("PolicyCommandRunner & RestrictedHostExecutor", () => {
    let tmpDir: string;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cmd-policy-"));
      await fs.writeFile(path.join(tmpDir, "sample.txt"), "hello world\n", "utf8");
    });

    afterEach(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it("executes read-only commands directly via execFile without shell or approval prompt", async () => {
      const prompter = vi.fn(async () => ({ approved: false, reason: "should not be called" }));
      const runner = new PolicyCommandRunner({
        approvalGate: { requestApproval: prompter },
      });

      const res = await runner.run("cat sample.txt", {
        cwd: tmpDir,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OPENAI_API_KEY: "secret" },
      });

      expect(res.mode).toBe("read-only");
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("hello world\n");
      expect(prompter).not.toHaveBeenCalled();
    });

    it("gates workspace-write commands behind approvalGate and scrubs env in RestrictedHostExecutor", async () => {
      const denyRunner = new PolicyCommandRunner({
        writeExecutor: new RestrictedHostExecutor(),
        approvalGate: {
          requestApproval: async () => ({ approved: false, reason: "User rejected shell write" }),
        },
      });

      await expect(
        denyRunner.run("echo hi > created.txt", { cwd: tmpDir, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof CommandPolicyError && err.code === "APPROVAL_DENIED",
      );

      const allowRunner = new PolicyCommandRunner({
        writeExecutor: new RestrictedHostExecutor(),
        approvalGate: {
          requestApproval: async () => ({ approved: true }),
        },
      });

      const res = await allowRunner.run("echo $OPENAI_API_KEY && echo done > created.txt", {
        cwd: tmpDir,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          OPENAI_API_KEY: "super-secret-value",
        },
      });

      expect(res.mode).toBe("workspace-write");
      expect(res.exitCode).toBe(0);
      expect(res.stdout.trim()).toBe("");
      const created = await fs.readFile(path.join(tmpDir, "created.txt"), "utf8");
      expect(created.trim()).toBe("done");
    });

    it("throws COMMAND_DENIED for denied commands without invoking executor or approvalGate", async () => {
      const prompter = vi.fn(async () => ({ approved: true }));
      const runner = new PolicyCommandRunner({
        approvalGate: { requestApproval: prompter },
      });

      await expect(runner.run("rm -rf /", { cwd: tmpDir })).rejects.toSatisfy(
        (err: unknown) => err instanceof CommandPolicyError && err.code === "COMMAND_DENIED",
      );
      expect(prompter).not.toHaveBeenCalled();
    });
  });
});
