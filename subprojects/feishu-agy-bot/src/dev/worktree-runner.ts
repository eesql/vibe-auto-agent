import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "../intake/normalizer.js";

export interface ExecCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ExternalExecFn = (
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs?: number,
) => Promise<ExecCommandResult>;

const PROTECTED_BRANCHES = new Set(["main", "master"]);

const defaultExternalExec: ExternalExecFn = (bin, args, cwd, timeoutMs = 120_000) =>
  new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: process.env,
      },
      (err, stdout, stderr) => {
        if (err) {
          const code =
            typeof (err as { code?: unknown }).code === "number"
              ? (err as { code: number }).code
              : 1;
          resolve({
            exitCode: code,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? err.message),
          });
          return;
        }
        resolve({
          exitCode: 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });

async function runGitOrThrow(
  cwd: string,
  args: string[],
  execFn: ExternalExecFn = defaultExternalExec,
): Promise<string> {
  const res = await execFn("git", args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (code=${res.exitCode}): ${redactSecrets(res.stderr || res.stdout).trim()}`,
    );
  }
  return res.stdout.trim();
}

export async function createIsolatedWorktree(opts: {
  repoDir: string;
  worktreePath: string;
  branchName: string;
  baseBranch?: string;
  execFn?: ExternalExecFn;
}): Promise<{ worktreePath: string; branchName: string }> {
  const execFn = opts.execFn ?? defaultExternalExec;
  if (PROTECTED_BRANCHES.has(opts.branchName.trim().toLowerCase())) {
    throw new Error(
      `Refusing to create worktree on protected branch "${opts.branchName}"`,
    );
  }

  const resolvedWt = path.resolve(opts.worktreePath);
  await fs.mkdir(path.dirname(resolvedWt), { recursive: true });

  // Clean up any stale worktree directory at the exact target path first
  try {
    await execFn("git", ["worktree", "remove", "--force", resolvedWt], opts.repoDir);
  } catch {
    // ignore if not registered
  }
  await fs.rm(resolvedWt, { recursive: true, force: true });

  let baseRef = "HEAD";
  if (opts.baseBranch) {
    const check = await execFn(
      "git",
      ["rev-parse", "--verify", opts.baseBranch],
      opts.repoDir,
    );
    if (check.exitCode === 0) {
      baseRef = opts.baseBranch;
    }
  }

  await runGitOrThrow(
    opts.repoDir,
    ["worktree", "add", "-B", opts.branchName, resolvedWt, baseRef],
    execFn,
  );

  return { worktreePath: resolvedWt, branchName: opts.branchName };
}

export interface VerifyCommandOutcome {
  command: string;
  exitCode: number;
  outputTail: string;
  durationMs: number;
}

export interface VerifyRunResult {
  passed: boolean;
  results: VerifyCommandOutcome[];
}

export async function runVerifyCommands(opts: {
  cwd: string;
  commands: string[];
  timeoutMs?: number;
  execFn?: ExternalExecFn;
}): Promise<VerifyRunResult> {
  const execFn = opts.execFn ?? defaultExternalExec;
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const results: VerifyCommandOutcome[] = [];

  for (const command of opts.commands) {
    const startedAt = Date.now();
    const res = await execFn("/bin/sh", ["-lc", command], opts.cwd, timeoutMs);
    const combined = redactSecrets(
      [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n"),
    );
    const tail =
      combined.length > 2000 ? `...(truncated)\n${combined.slice(-2000)}` : combined;
    results.push({
      command,
      exitCode: res.exitCode,
      outputTail: tail,
      durationMs: Date.now() - startedAt,
    });
    if (res.exitCode !== 0) {
      return { passed: false, results };
    }
  }

  return { passed: true, results };
}

export interface WorktreeChanges {
  changedFiles: string[];
  diffStat: string;
}

export async function inspectWorktreeChanges(
  worktreePath: string,
  execFn: ExternalExecFn = defaultExternalExec,
): Promise<WorktreeChanges> {
  const statusOut = await runGitOrThrow(
    worktreePath,
    ["status", "--porcelain"],
    execFn,
  );
  const changedFiles = statusOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.replace(/^[A-Z? ]+\s+/, ""));

  const diffRes = await execFn("git", ["diff", "--stat"], worktreePath);
  const diffStat = diffRes.stdout.trim();
  return { changedFiles, diffStat };
}

export interface PrPublishResult {
  commitSha: string;
  prUrl: string;
}

export async function commitPushAndCreatePr(opts: {
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  execFn?: ExternalExecFn;
  ghExecFn?: ExternalExecFn;
}): Promise<PrPublishResult> {
  const execFn = opts.execFn ?? defaultExternalExec;
  const ghExecFn = opts.ghExecFn ?? execFn;

  if (PROTECTED_BRANCHES.has(opts.branchName.trim().toLowerCase())) {
    throw new Error(
      `Refusing to push to protected branch "${opts.branchName}"`,
    );
  }

  const statusOut = await runGitOrThrow(
    opts.worktreePath,
    ["status", "--porcelain"],
    execFn,
  );
  if (statusOut.length > 0) {
    await runGitOrThrow(opts.worktreePath, ["add", "-A"], execFn);
    // Never commit worktree-local dependency symlinks or transient UI screenshots
    await execFn(
      "git",
      ["reset", "HEAD", "--", "node_modules", ".ui-screenshots"],
      opts.worktreePath,
    );
    const stagedDiff = await execFn(
      "git",
      ["diff", "--cached", "--quiet"],
      opts.worktreePath,
    );
    if (stagedDiff.exitCode !== 0) {
      await runGitOrThrow(
        opts.worktreePath,
        ["commit", "-m", opts.commitMessage],
        execFn,
      );
    }
  }

  const commitSha = await runGitOrThrow(
    opts.worktreePath,
    ["rev-parse", "HEAD"],
    execFn,
  );

  await runGitOrThrow(
    opts.worktreePath,
    ["push", "-u", "origin", opts.branchName],
    execFn,
  );

  const prRes = await ghExecFn(
    "gh",
    [
      "pr",
      "create",
      "--base",
      opts.baseBranch,
      "--head",
      opts.branchName,
      "--title",
      opts.prTitle,
      "--body",
      opts.prBody,
    ],
    opts.worktreePath,
  );
  if (prRes.exitCode !== 0) {
    throw new Error(
      `gh pr create failed (code=${prRes.exitCode}): ${redactSecrets(prRes.stderr || prRes.stdout).trim()}`,
    );
  }

  const prUrl =
    prRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^https?:\/\//.test(l)) ?? prRes.stdout.trim();

  return { commitSha, prUrl };
}

export async function cleanupWorktree(opts: {
  repoDir: string;
  worktreePath: string;
  execFn?: ExternalExecFn;
}): Promise<void> {
  const execFn = opts.execFn ?? defaultExternalExec;
  const resolvedWt = path.resolve(opts.worktreePath);
  await execFn("git", ["worktree", "remove", "--force", resolvedWt], opts.repoDir);
  await fs.rm(resolvedWt, { recursive: true, force: true });
}

export interface PrMergeResult {
  headSha: string;
  syncedMain: boolean;
  syncWarning?: string;
}

export async function mergePrAndSyncMain(opts: {
  repoDir: string;
  prUrl: string;
  baseBranch: string;
  execFn?: ExternalExecFn;
  ghExecFn?: ExternalExecFn;
}): Promise<PrMergeResult> {
  const execFn = opts.execFn ?? defaultExternalExec;
  const ghExecFn = opts.ghExecFn ?? execFn;

  const mergeRes = await ghExecFn(
    "gh",
    ["pr", "merge", opts.prUrl, "--merge", "--delete-branch"],
    opts.repoDir,
  );
  if (mergeRes.exitCode !== 0) {
    throw new Error(
      `gh pr merge failed (code=${mergeRes.exitCode}): ${redactSecrets(mergeRes.stderr || mergeRes.stdout).trim()}`,
    );
  }

  let syncedMain = false;
  let syncWarning: string | undefined;
  let headSha = "unknown";

  const statusRes = await execFn("git", ["status", "--porcelain"], opts.repoDir);
  const fetchRes = await execFn("git", ["fetch", "origin", opts.baseBranch], opts.repoDir);
  if (fetchRes.exitCode !== 0) {
    syncWarning = `远端拉取失败：${redactSecrets(fetchRes.stderr || fetchRes.stdout).trim()}`;
  } else if (statusRes.stdout.trim().length > 0) {
    syncWarning = `主仓库存在未提交改动，已跳过自动 pull；合并完成后请手动同步 \`${opts.baseBranch}\`。`;
  } else {
    const pullRes = await execFn(
      "git",
      ["merge", "--ff-only", `origin/${opts.baseBranch}`],
      opts.repoDir,
    );
    if (pullRes.exitCode === 0) {
      syncedMain = true;
    } else {
      syncWarning = `自动 fast-forward 失败：${redactSecrets(pullRes.stderr || pullRes.stdout).trim()}`;
    }
  }

  const shaRes = await execFn("git", ["rev-parse", "--short", "HEAD"], opts.repoDir);
  if (shaRes.exitCode === 0 && shaRes.stdout.trim()) {
    headSha = shaRes.stdout.trim();
  }

  return { headSha, syncedMain, syncWarning };
}

export interface UiVerificationResult {
  passed: boolean;
  exitCode: number;
  outputTail: string;
  screenshotPaths: string[];
}

const IMAGE_EXT_REGEX = /\.(?:png|jpe?g|webp)$/i;

export async function runUiVerification(opts: {
  cwd: string;
  command: string;
  screenshotsDir?: string;
  timeoutMs?: number;
  execFn?: ExternalExecFn;
}): Promise<UiVerificationResult> {
  const execFn = opts.execFn ?? defaultExternalExec;
  const timeoutMs = opts.timeoutMs ?? 240_000;
  const res = await execFn("/bin/sh", ["-lc", opts.command], opts.cwd, timeoutMs);
  const combined = redactSecrets(
    [res.stdout, res.stderr].filter((s) => s.trim().length > 0).join("\n"),
  );
  const outputTail = combined.length > 2_000 ? combined.slice(-2_000) : combined;

  const dirRel = opts.screenshotsDir?.trim() || ".ui-screenshots";
  const resolvedDir = path.resolve(opts.cwd, dirRel);
  const screenshotPaths: string[] = [];
  try {
    const entries = await fs.readdir(resolvedDir, { withFileTypes: true });
    const files = entries
      .filter((e) => e.isFile() && IMAGE_EXT_REGEX.test(e.name))
      .map((e) => path.join(resolvedDir, e.name))
      .sort();
    screenshotPaths.push(...files.slice(0, 5));
  } catch {
    // Screenshots directory is optional if the command produced none
  }

  return {
    passed: res.exitCode === 0,
    exitCode: res.exitCode,
    outputTail,
    screenshotPaths,
  };
}

export interface RepoReleaseContext {
  currentBranch: string;
  headSha: string;
  latestTag?: string;
  packageVersion?: string;
}

export async function inspectRepoReleaseContext(opts: {
  repoDir: string;
  execFn?: ExternalExecFn;
}): Promise<RepoReleaseContext> {
  const execFn = opts.execFn ?? defaultExternalExec;
  const branchRes = await execFn("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts.repoDir);
  const shaRes = await execFn("git", ["rev-parse", "--short", "HEAD"], opts.repoDir);
  const tagRes = await execFn("git", ["describe", "--tags", "--abbrev=0"], opts.repoDir);

  let packageVersion: string | undefined;
  try {
    const rawPkg = await fs.readFile(path.join(opts.repoDir, "package.json"), "utf8");
    const parsed = JSON.parse(rawPkg) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      packageVersion = parsed.version.trim();
    }
  } catch {
    packageVersion = undefined;
  }

  return {
    currentBranch: branchRes.exitCode === 0 ? branchRes.stdout.trim() : "unknown",
    headSha: shaRes.exitCode === 0 ? shaRes.stdout.trim() : "unknown",
    latestTag: tagRes.exitCode === 0 && tagRes.stdout.trim() ? tagRes.stdout.trim() : undefined,
    packageVersion,
  };
}
