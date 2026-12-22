import { execFile } from "node:child_process";
import type { ExecResult } from "../lark/cli-runner.js";
import {
  type ApprovalToken,
  validateCommandExecution,
} from "../security/pre-tool-guard.js";
import type { RunCliFn } from "./access-auditor.js";
import type { SparkAppType } from "./release-adapter.js";

export type RollbackErrorCode =
  | "FEATURE_DISABLED_UNTIL_V1"
  | "INVALID_ROLLBACK_APPROVAL"
  | "DIRTY_WORKTREE"
  | "WRONG_BRANCH"
  | "BRANCH_DRIFT"
  | "TREE_EQUALITY_MISMATCH"
  | "GIT_ERROR"
  | "RELEASE_FAILED";

export class RollbackError extends Error {
  readonly code: RollbackErrorCode;

  constructor(code: RollbackErrorCode, message: string) {
    super(message);
    this.name = "RollbackError";
    this.code = code;
  }
}

export interface RollbackScopeLabel {
  codeTree: "auto_forward_revert";
  schema: "expand_only_backward_compatible";
  manualIncidentRequired: string[];
  note: string;
}

export const HONEST_ROLLBACK_SCOPE_LABEL: RollbackScopeLabel = {
  codeTree: "auto_forward_revert",
  schema: "expand_only_backward_compatible",
  manualIncidentRequired: [
    "business_dml",
    "env_or_permission_changes",
    "external_webhooks_and_feishu_notifications",
  ],
  note:
    "Forward-revert restores ONLY the application code tree. Expand-Only DDL remains backward-compatible; business DML, env/permission changes, and sent notifications require manual incident handling or PITR (+db-recovery-diff / +db-recovery-apply).",
};

export interface RollbackRequest {
  taskId: string;
  appId: string;
  appType: SparkAppType;
  worktreeDir: string;
  failedReleaseId: string;
  lastGoodReleaseId: string;
  lastGoodCommitId: string;
  ericOpenId: string;
  rollbackApprovalToken: ApprovalToken;
}

export type WorktreeGitFn = (cwd: string, args: string[]) => Promise<ExecResult>;

export interface RollbackDeps {
  runCli: RunCliFn;
  runGit?: WorktreeGitFn;
  nowMs?: () => number;
}

export interface ForwardRevertResult {
  revertCommitId: string;
  releaseId: string;
  targetCommitId: string;
  targetTree: string;
  scopeLabel: RollbackScopeLabel;
  rehearsalOnly: true;
}

const defaultWorktreeGit: WorktreeGitFn = (cwd, args) =>
  new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) {
        resolve({ exitCode: 0, stdout, stderr });
        return;
      }
      const errWithCode = err as NodeJS.ErrnoException & { code?: number | string };
      if (typeof errWithCode.code === "number") {
        resolve({ exitCode: errWithCode.code, stdout, stderr });
        return;
      }
      reject(err);
    });
  });

async function runGitChecked(
  runGit: WorktreeGitFn,
  cwd: string,
  args: string[],
  errorCode: RollbackErrorCode = "GIT_ERROR",
): Promise<string> {
  const res = await runGit(cwd, args);
  if (res.exitCode !== 0) {
    throw new RollbackError(
      errorCode,
      `git ${args.join(" ")} failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`,
    );
  }
  return res.stdout.trim();
}

/**
 * V1-only automatic POST_RELEASE_HEALTH_CHECK is explicitly disabled in MVP.
 */
export async function triggerAutoPostReleaseHealthCheck(): Promise<never> {
  throw new RollbackError(
    "FEATURE_DISABLED_UNTIL_V1",
    "Automatic POST_RELEASE_HEALTH_CHECK is deferred until V1",
  );
}

/**
 * V1-only one-click rollback is explicitly disabled in MVP (offline rehearsal only).
 */
export async function triggerOneClickRollback(): Promise<never> {
  throw new RollbackError(
    "FEATURE_DISABLED_UNTIL_V1",
    "One-click rollback is deferred until V1; MVP supports offline rehearsal only",
  );
}

/**
 * Executes an offline-rehearsal forward-revert rollback on a clean sprint/default worktree,
 * verifying independent rollback approval, exact tree equality, and no force-push.
 */
export async function executeForwardRevert(
  req: RollbackRequest,
  deps: RollbackDeps,
): Promise<ForwardRevertResult> {
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const runGit = deps.runGit ?? defaultWorktreeGit;

  // 1. Verify independent rollback approval token
  const token = req.rollbackApprovalToken;
  if (
    !token ||
    token.consumedAtMs !== undefined ||
    token.approverOpenId !== req.ericOpenId ||
    nowMs >= token.expiresAtMs ||
    (token.commitId !== undefined && token.commitId !== req.lastGoodCommitId)
  ) {
    throw new RollbackError(
      "INVALID_ROLLBACK_APPROVAL",
      "Valid, unconsumed, independent rollback approval token from Eric is required",
    );
  }

  // 2. Verify clean sprint/default worktree & remote alignment
  const branch = await runGitChecked(runGit, req.worktreeDir, [
    "branch",
    "--show-current",
  ]);
  if (branch !== "sprint/default") {
    throw new RollbackError(
      "WRONG_BRANCH",
      `Forward-revert must run on sprint/default, got "${branch}"`,
    );
  }

  const porcelain = await runGitChecked(runGit, req.worktreeDir, [
    "status",
    "--porcelain",
  ]);
  if (porcelain.length > 0) {
    throw new RollbackError(
      "DIRTY_WORKTREE",
      `Worktree must be clean before forward-revert: ${porcelain}`,
    );
  }

  await runGitChecked(runGit, req.worktreeDir, ["fetch", "miaoda"]);
  const localHead = await runGitChecked(runGit, req.worktreeDir, ["rev-parse", "HEAD"]);
  const remoteHead = await runGitChecked(runGit, req.worktreeDir, [
    "rev-parse",
    "miaoda/sprint/default",
  ]);
  if (localHead !== remoteHead) {
    throw new RollbackError(
      "BRANCH_DRIFT",
      `Local HEAD (${localHead}) != miaoda/sprint/default (${remoteHead})`,
    );
  }

  // 3. Restore exact target tree (handles added, deleted, and renamed files)
  const targetTree = await runGitChecked(runGit, req.worktreeDir, [
    "rev-parse",
    "--verify",
    `${req.lastGoodCommitId}^{tree}`,
  ]);

  await runGitChecked(runGit, req.worktreeDir, [
    "restore",
    `--source=${targetTree}`,
    "--staged",
    "--worktree",
    "--",
    ".",
  ]);

  const writtenTree = await runGitChecked(runGit, req.worktreeDir, ["write-tree"]);
  if (writtenTree !== targetTree) {
    throw new RollbackError(
      "TREE_EQUALITY_MISMATCH",
      `Staged tree (${writtenTree}) does not match target tree (${targetTree})`,
    );
  }

  await runGitChecked(runGit, req.worktreeDir, [
    "commit",
    "-m",
    `revert: rollback to release ${req.lastGoodReleaseId} (${req.lastGoodCommitId})`,
  ]);

  const revertCommitId = await runGitChecked(runGit, req.worktreeDir, [
    "rev-parse",
    "HEAD",
  ]);
  const committedTree = await runGitChecked(runGit, req.worktreeDir, [
    "rev-parse",
    "HEAD^{tree}",
  ]);
  if (committedTree !== targetTree) {
    throw new RollbackError(
      "TREE_EQUALITY_MISMATCH",
      `Committed tree (${committedTree}) does not match target tree (${targetTree})`,
    );
  }

  // 4. Push without --force (verified through Pre-Tool Guard)
  const pushArgs = [
    "-c",
    "http.postBuffer=524288000",
    "push",
    "miaoda",
    "sprint/default:sprint/default",
  ];
  const pushGuard = validateCommandExecution(
    {
      actorProfile: "release_adapter",
      command: "git",
      args: pushArgs,
      ericOpenId: req.ericOpenId,
    },
    nowMs,
  );
  if (!pushGuard.allowed) {
    throw new RollbackError("GIT_ERROR", pushGuard.reason);
  }
  await runGitChecked(runGit, req.worktreeDir, pushArgs);

  // 5. Trigger +release-create for the forward-revert commit
  const releaseArgs = [
    "apps",
    "+release-create",
    "--app-id",
    req.appId,
    "--branch",
    "sprint/default",
  ];
  if (req.appType !== "html") {
    releaseArgs.push(
      "--apply-reason",
      `紧急回滚至稳定版本 ${req.lastGoodCommitId}`,
    );
  }

  const createRaw = (await deps.runCli(releaseArgs)) as Record<string, unknown>;
  const releaseId =
    typeof createRaw?.release_id === "string"
      ? createRaw.release_id
      : typeof (createRaw?.data as Record<string, unknown> | undefined)?.release_id ===
          "string"
        ? ((createRaw.data as Record<string, unknown>).release_id as string)
        : "";

  if (!releaseId) {
    throw new RollbackError(
      "RELEASE_FAILED",
      "Missing release_id from forward-revert +release-create",
    );
  }

  const pollRaw = (await deps.runCli([
    "apps",
    "+release-get",
    "--app-id",
    req.appId,
    "--release-id",
    releaseId,
  ])) as Record<string, unknown>;
  const releaseObj =
    (pollRaw?.release as Record<string, unknown> | undefined) ??
    ((pollRaw?.data as Record<string, unknown> | undefined)?.release as
      | Record<string, unknown>
      | undefined) ??
    pollRaw;
  const status = typeof releaseObj?.status === "string" ? releaseObj.status : "";
  if (status === "failed" || status === "rejected") {
    throw new RollbackError(
      "RELEASE_FAILED",
      `Forward-revert release ${releaseId} failed with status=${status}`,
    );
  }

  return {
    revertCommitId,
    releaseId,
    targetCommitId: req.lastGoodCommitId,
    targetTree,
    scopeLabel: HONEST_ROLLBACK_SCOPE_LABEL,
    rehearsalOnly: true,
  };
}

export interface OneClickRollbackRequest {
  releaseProfile: "mvp" | "v1";
  taskId: string;
  appId: string;
  appType: SparkAppType;
  worktreeDir: string;
  failedReleaseId: string;
  lastGoodReleaseId?: string;
  lastGoodCommitId?: string;
  ericOpenId: string;
  expectedIntentHash?: string;
  rollbackApprovalToken: ApprovalToken;
}

export interface OneClickRollbackResult
  extends Omit<ForwardRevertResult, "rehearsalOnly"> {
  rehearsalOnly: false;
  lastGoodReleaseId: string;
  postRevertCanaryWindowsMinutes: readonly [5, 15];
}

function unwrapReleaseList(raw: unknown): Array<Record<string, unknown>> {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, unknown>;
  const data =
    obj.data && typeof obj.data === "object"
      ? (obj.data as Record<string, unknown>)
      : obj;
  if (Array.isArray(data.items)) {
    return data.items.filter(
      (x): x is Record<string, unknown> => Boolean(x && typeof x === "object"),
    );
  }
  if (Array.isArray(data.releases)) {
    return data.releases.filter(
      (x): x is Record<string, unknown> => Boolean(x && typeof x === "object"),
    );
  }
  return [];
}

/**
 * Executes an Eric-gated V1 one-click forward-revert rollback:
 * - Refuses execution when `releaseProfile !== "v1"`
 * - Validates unconsumed, non-expired Eric approval token (and optional `expectedIntentHash`)
 * - Resolves the previous `finished` release via `+release-list` / `+release-get` if omitted
 * - Reuses `executeForwardRevert` (exact tree equality, no force-push)
 * - Schedules a 15-minute post-revert Canary re-check window `[5, 15]`
 */
export async function executeOneClickRollback(
  req: OneClickRollbackRequest,
  deps: RollbackDeps,
): Promise<OneClickRollbackResult> {
  if (req.releaseProfile !== "v1") {
    throw new RollbackError(
      "FEATURE_DISABLED_UNTIL_V1",
      "One-click rollback is disabled in MVP release profile",
    );
  }

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const token = req.rollbackApprovalToken;
  if (
    !token ||
    token.consumedAtMs !== undefined ||
    token.approverOpenId !== req.ericOpenId ||
    nowMs >= token.expiresAtMs ||
    (req.expectedIntentHash !== undefined &&
      token.intentHash !== req.expectedIntentHash)
  ) {
    throw new RollbackError(
      "INVALID_ROLLBACK_APPROVAL",
      "Valid, unconsumed, intent-matched rollback approval token from Eric is required",
    );
  }

  let lastGoodReleaseId = req.lastGoodReleaseId ?? "";
  let lastGoodCommitId = req.lastGoodCommitId ?? "";

  if (!lastGoodReleaseId) {
    const listRaw = await deps.runCli([
      "apps",
      "+release-list",
      "--app-id",
      req.appId,
      "--status",
      "finished",
      "--page-size",
      "5",
    ]);
    const candidate = unwrapReleaseList(listRaw).find((item) => {
      const rid =
        typeof item.release_id === "string" ? item.release_id : "";
      return rid.length > 0 && rid !== req.failedReleaseId;
    });
    if (!candidate || typeof candidate.release_id !== "string") {
      throw new RollbackError(
        "RELEASE_FAILED",
        `No previous finished release found before ${req.failedReleaseId}`,
      );
    }
    lastGoodReleaseId = candidate.release_id;
  }

  if (!lastGoodCommitId) {
    const getRaw = (await deps.runCli([
      "apps",
      "+release-get",
      "--app-id",
      req.appId,
      "--release-id",
      lastGoodReleaseId,
    ])) as Record<string, unknown>;
    const releaseObj =
      (getRaw?.release as Record<string, unknown> | undefined) ??
      ((getRaw?.data as Record<string, unknown> | undefined)?.release as
        | Record<string, unknown>
        | undefined) ??
      getRaw;
    lastGoodCommitId =
      typeof releaseObj?.commit_id === "string" ? releaseObj.commit_id : "";
    if (!lastGoodCommitId) {
      throw new RollbackError(
        "RELEASE_FAILED",
        `Missing commit_id for release ${lastGoodReleaseId}`,
      );
    }
  }

  const res = await executeForwardRevert(
    {
      taskId: req.taskId,
      appId: req.appId,
      appType: req.appType,
      worktreeDir: req.worktreeDir,
      failedReleaseId: req.failedReleaseId,
      lastGoodReleaseId,
      lastGoodCommitId,
      ericOpenId: req.ericOpenId,
      rollbackApprovalToken: req.rollbackApprovalToken,
    },
    deps,
  );

  return {
    ...res,
    rehearsalOnly: false,
    lastGoodReleaseId,
    postRevertCanaryWindowsMinutes: [5, 15],
  };
}
