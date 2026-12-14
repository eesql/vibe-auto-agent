import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "../security/secret-redactor.js";

export type HarnessId = "antigravity" | "codex";

export interface TaskContext {
  taskId: string;
  repoDir: string;
  baseBranch?: string;
  specPath?: string;
  planPath?: string;
}

export interface WorkspaceHandle {
  taskId: string;
  workspaceDir: string;
  branch: string;
  agentsMdPath?: string;
  skillsDir?: string;
  discoveredSkills: string[];
}

export interface HarnessCapabilities {
  supportsSubagents: boolean;
  supportsNativeSkills: boolean;
  supportsHeadlessCli: boolean;
}

export type PhaseKind =
  | "spec"
  | "plan"
  | "implement"
  | "review"
  | "fix"
  | "spec_backfill";

export type AllowedToolsProfile = "read_only" | "local_dev_no_prod_cli";

export interface PhaseRequest {
  phase: PhaseKind;
  workspaceDir: string;
  specPath: string;
  planPath?: string;
  allowedToolsProfile: AllowedToolsProfile;
  maxWallClockSec: number;
  freshContext: boolean;
  sessionId?: string;
}

export interface ReviewReport {
  approved: boolean;
  findings: string[];
  summary: string;
}

export interface PhaseResult {
  ok: boolean;
  sessionId: string;
  harnessId: string;
  phase: PhaseKind;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  aborted?: boolean;
  dirtyWorkingTree?: boolean;
  reviewReport?: ReviewReport;
  error?: string;
}

export interface HarnessAdapter {
  readonly id: string;
  readonly capabilities: HarnessCapabilities;
  prepareWorkspace(ctx: TaskContext): Promise<WorkspaceHandle>;
  runPhase(req: PhaseRequest): Promise<PhaseResult>;
  abort(sessionId: string): Promise<void>;
}

export interface SpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  aborted?: boolean;
}

export type SpawnFn = (
  cmd: string,
  args: string[],
  options: SpawnOptions,
) => Promise<SpawnResult>;

export interface AdapterOptions {
  cliBin?: string;
  spawnFn?: SpawnFn;
  baseEnv?: NodeJS.ProcessEnv;
}

const SAFE_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "NODE_ENV",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
] as const;

const SENSITIVE_KEY_PATTERN =
  /(secret|token|password|passwd|api_key|apikey|credential|private_key)/i;

/**
 * Builds an allowlisted child-process environment with credentials stripped
 * and lark-cli update/skills notifiers disabled.
 */
export function buildSanitizedEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_ALLOWLIST) {
    const val = baseEnv[key];
    if (val !== undefined && !SENSITIVE_KEY_PATTERN.test(key)) {
      env[key] = val;
    }
  }
  env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = "1";
  env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = "1";
  return env;
}

const defaultSpawnFn: SpawnFn = (cmd, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const terminateGroup = () => {
      if (child.pid === undefined) return;
      try {
        if (process.platform !== "win32") {
          process.kill(-child.pid, "SIGTERM");
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // Process may already have exited.
      }
      killTimer = setTimeout(() => {
        if (child.pid === undefined) return;
        try {
          if (process.platform !== "win32") {
            process.kill(-child.pid, "SIGKILL");
          } else {
            child.kill("SIGKILL");
          }
        } catch {
          // Process already exited.
        }
      }, 2000);
    };

    const onAbort = () => {
      aborted = true;
      terminateGroup();
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateGroup();
      }, options.timeoutMs);
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: code ?? (aborted || timedOut ? 143 : 1),
        stdout,
        stderr,
        timedOut,
        aborted,
      });
    });
  });

function isWorkingTreeDirty(workspaceDir: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (!fs.existsSync(path.join(workspaceDir, ".git"))) {
      resolve(false);
      return;
    }
    execFile(
      "git",
      ["status", "--porcelain"],
      { cwd: workspaceDir },
      (err, stdout) => {
        if (err) {
          resolve(false);
          return;
        }
        resolve(stdout.trim().length > 0);
      },
    );
  });
}

function parseReviewReport(stdout: string): ReviewReport | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.approved !== "boolean") {
      return undefined;
    }
    const findings = Array.isArray(parsed.findings)
      ? parsed.findings.map((item) => redactSecrets(String(item)))
      : [];
    const summary =
      typeof parsed.summary === "string"
        ? redactSecrets(parsed.summary)
        : "";
    return {
      approved: parsed.approved,
      findings,
      summary,
    };
  } catch {
    return undefined;
  }
}

/**
 * Shared base implementation for CLI-backed HarnessAdapter implementations.
 */
export abstract class BaseCliHarnessAdapter implements HarnessAdapter {
  abstract readonly id: string;
  abstract readonly capabilities: HarnessCapabilities;
  protected abstract readonly defaultCliBin: string;

  private readonly cliBinOverride?: string;
  private readonly spawnFn: SpawnFn;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly activeSessions = new Map<string, AbortController>();

  constructor(options: AdapterOptions = {}) {
    this.cliBinOverride = options.cliBin;
    this.spawnFn = options.spawnFn ?? defaultSpawnFn;
    this.baseEnv = options.baseEnv;
  }

  protected get cliBin(): string {
    return this.cliBinOverride ?? this.defaultCliBin;
  }

  protected abstract buildCliArgs(req: PhaseRequest, prompt: string): string[];

  protected buildPrompt(req: PhaseRequest): string {
    const parts = [
      `Phase: ${req.phase}`,
      `Spec: ${req.specPath}`,
      req.planPath ? `Plan: ${req.planPath}` : undefined,
      `Profile: ${req.allowedToolsProfile}`,
      req.phase === "review"
        ? "Return a structured JSON review report with {approved, findings, summary} without modifying any files."
        : undefined,
    ].filter((part): part is string => Boolean(part));
    return parts.join("\n");
  }

  async prepareWorkspace(ctx: TaskContext): Promise<WorkspaceHandle> {
    const branch = `vibe/${ctx.taskId}`;
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: ctx.repoDir,
      stdio: "ignore",
    });

    let branchExists = false;
    try {
      execFileSync("git", ["rev-parse", "--verify", `refs/heads/${branch}`], {
        cwd: ctx.repoDir,
        stdio: "ignore",
      });
      branchExists = true;
    } catch {
      branchExists = false;
    }

    if (branchExists) {
      execFileSync("git", ["checkout", branch], {
        cwd: ctx.repoDir,
        stdio: "ignore",
      });
    } else {
      const checkoutArgs = ctx.baseBranch
        ? ["checkout", "-b", branch, ctx.baseBranch]
        : ["checkout", "-b", branch];
      execFileSync("git", checkoutArgs, {
        cwd: ctx.repoDir,
        stdio: "ignore",
      });
    }

    const candidateAgentsMd = path.join(ctx.repoDir, "AGENTS.md");
    const agentsMdPath = fs.existsSync(candidateAgentsMd)
      ? candidateAgentsMd
      : undefined;

    const candidateSkillsDir = path.join(ctx.repoDir, ".agents", "skills");
    let skillsDir: string | undefined;
    const discoveredSkills: string[] = [];

    if (fs.existsSync(candidateSkillsDir)) {
      skillsDir = candidateSkillsDir;
      for (const entry of fs.readdirSync(candidateSkillsDir, {
        withFileTypes: true,
      })) {
        if (entry.isDirectory()) {
          discoveredSkills.push(entry.name);
        }
      }
      discoveredSkills.sort();
    }

    return {
      taskId: ctx.taskId,
      workspaceDir: ctx.repoDir,
      branch,
      agentsMdPath,
      skillsDir,
      discoveredSkills,
    };
  }

  async runPhase(req: PhaseRequest): Promise<PhaseResult> {
    const sessionId = req.sessionId ?? crypto.randomUUID();

    if (req.phase === "review") {
      if (req.allowedToolsProfile !== "read_only") {
        return {
          ok: false,
          sessionId,
          harnessId: this.id,
          phase: req.phase,
          exitCode: 1,
          stdout: "",
          stderr: "",
          error: "Review phase requires allowedToolsProfile: read_only",
        };
      }
      if (!req.freshContext) {
        return {
          ok: false,
          sessionId,
          harnessId: this.id,
          phase: req.phase,
          exitCode: 1,
          stdout: "",
          stderr: "",
          error: "Review phase requires freshContext: true",
        };
      }
    }

    const controller = new AbortController();
    this.activeSessions.set(sessionId, controller);

    try {
      const prompt = this.buildPrompt(req);
      const args = this.buildCliArgs(req, prompt);
      const env = buildSanitizedEnv(this.baseEnv);

      const spawnRes = await this.spawnFn(this.cliBin, args, {
        cwd: req.workspaceDir,
        env,
        timeoutMs: req.maxWallClockSec * 1000,
        signal: controller.signal,
      });

      const redactedStdout = redactSecrets(spawnRes.stdout);
      const redactedStderr = redactSecrets(spawnRes.stderr);

      let dirtyWorkingTree = false;
      if (req.phase === "review") {
        dirtyWorkingTree = await isWorkingTreeDirty(req.workspaceDir);
      }

      const reviewReport =
        req.phase === "review" ? parseReviewReport(redactedStdout) : undefined;

      const ok =
        spawnRes.exitCode === 0 &&
        !spawnRes.timedOut &&
        !spawnRes.aborted &&
        !dirtyWorkingTree;

      return {
        ok,
        sessionId,
        harnessId: this.id,
        phase: req.phase,
        exitCode: spawnRes.exitCode,
        stdout: redactedStdout,
        stderr: redactedStderr,
        timedOut: spawnRes.timedOut,
        aborted: spawnRes.aborted,
        dirtyWorkingTree: dirtyWorkingTree || undefined,
        reviewReport,
        error: dirtyWorkingTree
          ? "Review phase modified working tree"
          : undefined,
      };
    } finally {
      this.activeSessions.delete(sessionId);
    }
  }

  async abort(sessionId: string): Promise<void> {
    const controller = this.activeSessions.get(sessionId);
    if (controller) {
      controller.abort();
    }
  }
}
