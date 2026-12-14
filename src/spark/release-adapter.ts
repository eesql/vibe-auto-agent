import { createHash, randomUUID } from "node:crypto";
import { backfillLivingSpecFile } from "../docs/spec-backfill.js";
import type { ExecResult } from "../lark/cli-runner.js";
import type { LedgerStore } from "../ledger/state-machine.js";
import {
  type ApprovalToken,
  validateCommandExecution,
} from "../security/pre-tool-guard.js";
import {
  auditFourPermissions,
  type AuditFourPermissionsResult,
  type RunCliFn,
} from "./access-auditor.js";

export type SparkAppType = "full_stack" | "frontend" | "html";

export type WriteIntentStatus =
  | "INTENT_PERSISTED"
  | "DISPATCHING"
  | "RECONCILING"
  | "RECONCILED"
  | "RECONCILE_REQUIRED"
  | "RELEASE_FAILED";

export interface WriteIntentRecord {
  intentId: string;
  taskId: string;
  appId: string;
  appType: SparkAppType;
  action: "db_env_migrate" | "git_push_miaoda" | "release_create" | "git_4way_sync";
  status: WriteIntentStatus;
  commitId: string;
  branch: string;
  applyReason?: string;
  releaseId?: string;
  livingSpecPath?: string;
  taskSpecPath?: string;
  specSummary?: string;
  error?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface WriteIntentStore {
  persist(intent: WriteIntentRecord): void;
  update(intentId: string, patch: Partial<WriteIntentRecord>): WriteIntentRecord;
  listByTask(taskId: string): WriteIntentRecord[];
  findLatestReleaseIntent(taskId: string): WriteIntentRecord | undefined;
}

export class InMemoryWriteIntentStore implements WriteIntentStore {
  private readonly intents = new Map<string, WriteIntentRecord>();

  persist(intent: WriteIntentRecord): void {
    this.intents.set(intent.intentId, { ...intent });
  }

  update(intentId: string, patch: Partial<WriteIntentRecord>): WriteIntentRecord {
    const existing = this.intents.get(intentId);
    if (!existing) {
      throw new Error(`Write intent not found: ${intentId}`);
    }
    const updated: WriteIntentRecord = {
      ...existing,
      ...patch,
      updatedAtMs: patch.updatedAtMs ?? Date.now(),
    };
    this.intents.set(intentId, updated);
    return { ...updated };
  }

  listByTask(taskId: string): WriteIntentRecord[] {
    return Array.from(this.intents.values()).filter((i) => i.taskId === taskId);
  }

  findLatestReleaseIntent(taskId: string): WriteIntentRecord | undefined {
    const matches = this.listByTask(taskId).filter(
      (i) => i.action === "release_create" && Boolean(i.releaseId),
    );
    return matches[matches.length - 1];
  }
}

export type ReleaseErrorCode =
  | "INTENT_HASH_MISMATCH"
  | "DEBUG_FLAG_FORBIDDEN"
  | "REUSED_APPROVAL_TOKEN"
  | "EXPIRED_APPROVAL_TOKEN"
  | "UNAUTHORIZED_APPROVER"
  | "COMMIT_MISMATCH"
  | "INVALID_APPROVAL_GATE"
  | "MISSING_APPROVAL_TOKEN"
  | "MISSING_APPLY_REASON"
  | "MIGRATION_CONFIRMATION_REQUIRED"
  | "MIGRATION_VERIFY_FAILED"
  | "BRANCH_DRIFT"
  | "RECONCILE_REQUIRED"
  | "RELEASE_FAILED"
  | "RELEASE_TIMEOUT"
  | "SHA_MISMATCH"
  | "NO_PERSISTED_RELEASE"
  | "GIT_SYNC_FAILED"
  | "GUARD_DENIED";

export class ReleaseError extends Error {
  readonly code: ReleaseErrorCode;
  readonly releaseId?: string;

  constructor(code: ReleaseErrorCode, message: string, releaseId?: string) {
    super(message);
    this.name = "ReleaseError";
    this.code = code;
    this.releaseId = releaseId;
  }
}

export interface DbMigrationRequest {
  required: boolean;
  irreversible?: boolean;
  confirmedByEric?: boolean;
  migrationToken?: ApprovalToken;
}

export interface ReleaseApprovalToken {
  tokenId: string;
  taskId: string;
  gate: "G4" | "G2" | "G1" | "G3" | "SINGLE_HIGH_RISK";
  approverOpenId: string;
  commitId?: string | null;
  intentHash?: string;
  consumedAtMs?: number | null;
  expiresAtMs: number;
}

export interface ReleaseRequest {
  taskId: string;
  appId: string;
  appType: SparkAppType;
  branch: string;
  applyReason?: string;
  commitId: string;
  diffHash?: string;
  dbEnvDiffHash?: string;
  permissionSnapshotHash?: string;
  debugFlags?: Record<string, boolean>;
  expectedIntentHash?: string;
  approvalToken: ReleaseApprovalToken;
  ericOpenId: string;
  dbMigration?: DbMigrationRequest;
  livingSpecPath?: string;
  taskSpecPath?: string;
  specSummary?: string;
  date?: string;
}

export type RunGitFn = (args: string[]) => Promise<ExecResult>;

export interface ReleaseDeps {
  runCli: RunCliFn;
  runGit: RunGitFn;
  ledger?: LedgerStore;
  intentStore?: WriteIntentStore;
  verifyMigrationPre?: () => Promise<{ ok: boolean; reason?: string }>;
  verifyMigrationPost?: () => Promise<{ ok: boolean; reason?: string }>;
  auditPermissions?: typeof auditFourPermissions;
  maxPolls?: number;
  pollIntervalMs?: number;
  nowMs?: () => number;
}

export interface ReleaseResult {
  status: "finished" | "pending_approval";
  releaseId: string;
  approvalUrl?: string;
  onlineUrl?: string;
  commitId?: string;
  auditResult?: AuditFourPermissionsResult;
  specBackfillStatus?: "backfilled" | "SPEC_BACKFILL_PENDING" | "skipped";
}

export function computeReleaseIntentHash(
  req: Pick<
    ReleaseRequest,
    | "taskId"
    | "appId"
    | "appType"
    | "branch"
    | "commitId"
    | "applyReason"
    | "diffHash"
    | "dbEnvDiffHash"
    | "permissionSnapshotHash"
    | "debugFlags"
  >,
): string {
  const sortedDebugFlags = Object.fromEntries(
    Object.entries(req.debugFlags ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  );
  return createHash("sha256")
    .update(
      JSON.stringify({
        taskId: req.taskId,
        appId: req.appId,
        appType: req.appType,
        branch: req.branch,
        commitId: req.commitId,
        applyReason: req.applyReason ?? null,
        diffHash: req.diffHash ?? null,
        dbEnvDiffHash: req.dbEnvDiffHash ?? null,
        permissionSnapshotHash: req.permissionSnapshotHash ?? null,
        debugFlags: sortedDebugFlags,
      }),
    )
    .digest("hex");
}

function toGuardToken(token: ReleaseApprovalToken): ApprovalToken {
  const gate =
    token.gate === "G4" || token.gate === "G2" || token.gate === "SINGLE_HIGH_RISK"
      ? token.gate
      : "G2";
  return {
    tokenId: token.tokenId,
    taskId: token.taskId,
    gate,
    approverOpenId: token.approverOpenId,
    commitId: token.commitId ?? undefined,
    intentHash: token.intentHash,
    consumedAtMs: token.consumedAtMs ?? undefined,
    expiresAtMs: token.expiresAtMs,
  };
}

function mapGuardDenyCode(code: string): ReleaseErrorCode {
  switch (code) {
    case "INTENT_HASH_MISMATCH":
    case "REUSED_APPROVAL_TOKEN":
    case "EXPIRED_APPROVAL_TOKEN":
    case "UNAUTHORIZED_APPROVER":
    case "COMMIT_MISMATCH":
    case "INVALID_APPROVAL_GATE":
    case "MISSING_APPROVAL_TOKEN":
      return code;
    default:
      return "GUARD_DENIED";
  }
}

function unwrapCliPayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  if (obj.ok === true && obj.data && typeof obj.data === "object") {
    return obj.data as Record<string, unknown>;
  }
  return obj;
}

function extractReleaseId(raw: unknown): string {
  const payload = unwrapCliPayload(raw);
  if (typeof payload.release_id === "string" && payload.release_id.length > 0) {
    return payload.release_id;
  }
  const rel = payload.release;
  if (rel && typeof rel === "object") {
    const relId = (rel as Record<string, unknown>).release_id;
    if (typeof relId === "string" && relId.length > 0) {
      return relId;
    }
  }
  return "";
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function runFourWayGitSync(runGit: RunGitFn): Promise<void> {
  const commands: string[][] = [
    ["fetch", "miaoda"],
    ["merge", "--ff-only", "miaoda/main"],
    ["push", "origin", "main"],
  ];
  for (const args of commands) {
    const res = await runGit(args);
    if (res.exitCode !== 0) {
      throw new ReleaseError(
        "GIT_SYNC_FAILED",
        `4-way Git sync failed at "git ${args.join(" ")}": ${res.stderr || res.stdout}`,
      );
    }
  }
}

async function pollAndFinalizeRelease(params: {
  taskId: string;
  appId: string;
  releaseId: string;
  expectedCommitId: string;
  livingSpecPath?: string;
  taskSpecPath?: string;
  specSummary?: string;
  date?: string;
  intentId?: string;
  deps: ReleaseDeps;
}): Promise<ReleaseResult> {
  const { deps, taskId, appId, releaseId, expectedCommitId } = params;
  const maxPolls = deps.maxPolls ?? 30;
  const pollIntervalMs = deps.pollIntervalMs ?? 0;

  for (let attempt = 0; attempt < maxPolls; attempt += 1) {
    const raw = await deps.runCli([
      "apps",
      "+release-get",
      "--app-id",
      appId,
      "--release-id",
      releaseId,
    ]);
    const payload = unwrapCliPayload(raw);
    const release =
      payload.release && typeof payload.release === "object"
        ? (payload.release as Record<string, unknown>)
        : payload;

    const status = typeof release.status === "string" ? release.status.toLowerCase() : "";
    const currentNode =
      release.current_node_info && typeof release.current_node_info === "object"
        ? (release.current_node_info as Record<string, unknown>)
        : undefined;
    const nodeStatus =
      currentNode && typeof currentNode.current_status === "string"
        ? currentNode.current_status.toUpperCase()
        : "";

    if (nodeStatus === "PENDING") {
      const approvalUrl =
        currentNode && typeof currentNode.approval_url === "string"
          ? currentNode.approval_url
          : undefined;
      if (deps.ledger) {
        deps.ledger.appendAudit({
          taskId,
          eventType: "RELEASE_PENDING_APPROVAL",
          payload: { releaseId, approvalUrl },
        });
      }
      return {
        status: "pending_approval",
        releaseId,
        approvalUrl,
      };
    }

    if (
      status === "rejected" ||
      status === "failed" ||
      status === "cancelled" ||
      nodeStatus === "REJECTED" ||
      nodeStatus === "FAILED"
    ) {
      if (params.intentId && deps.intentStore) {
        deps.intentStore.update(params.intentId, {
          status: "RELEASE_FAILED",
          error: `Release ${releaseId} ended with status=${status || nodeStatus}`,
        });
      }
      throw new ReleaseError(
        "RELEASE_FAILED",
        `Release ${releaseId} failed or was rejected (status=${status || nodeStatus})`,
        releaseId,
      );
    }

    if (status === "finished") {
      const actualCommitId =
        typeof release.commit_id === "string" && release.commit_id.length > 0
          ? release.commit_id
          : undefined;
      if (actualCommitId && actualCommitId !== expectedCommitId) {
        throw new ReleaseError(
          "SHA_MISMATCH",
          `Post-finished SHA mismatch: expected ${expectedCommitId}, got ${actualCommitId}`,
          releaseId,
        );
      }

      if (params.intentId && deps.intentStore) {
        deps.intentStore.update(params.intentId, { status: "RECONCILED" });
      }

      await runFourWayGitSync(deps.runGit);

      const auditFn = deps.auditPermissions ?? auditFourPermissions;
      const auditResult = await auditFn(appId, { runCli: deps.runCli });

      let specBackfillStatus: "backfilled" | "SPEC_BACKFILL_PENDING" | "skipped" = "skipped";
      if (params.livingSpecPath && params.taskSpecPath) {
        try {
          backfillLivingSpecFile(params.livingSpecPath, params.taskSpecPath, {
            releaseId,
            specPath: params.taskSpecPath,
            date: params.date ?? new Date().toISOString().slice(0, 10),
            summary: params.specSummary ?? `Release ${releaseId}`,
          });
          specBackfillStatus = "backfilled";
        } catch (err) {
          specBackfillStatus = "SPEC_BACKFILL_PENDING";
          if (deps.ledger) {
            deps.ledger.appendAudit({
              taskId,
              eventType: "SPEC_BACKFILL_PENDING",
              payload: {
                releaseId,
                error: err instanceof Error ? err.message : String(err),
              },
            });
          }
        }
      }

      const onlineUrl =
        typeof release.online_url === "string" ? release.online_url : undefined;

      return {
        status: "finished",
        releaseId,
        commitId: actualCommitId ?? expectedCommitId,
        onlineUrl,
        auditResult,
        specBackfillStatus,
      };
    }

    await sleep(pollIntervalMs);
  }

  throw new ReleaseError(
    "RELEASE_TIMEOUT",
    `Timed out polling release ${releaseId} after ${maxPolls} attempts`,
    releaseId,
  );
}

/**
 * Executes a G4-gated Spark/Miaoda release following the 4-ref Git protocol,
 * write-intent persistence, and post-release verification.
 */
export async function executeRelease(
  req: ReleaseRequest,
  deps: ReleaseDeps,
): Promise<ReleaseResult> {
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const intentStore = deps.intentStore ?? new InMemoryWriteIntentStore();

  // 1. Block active debug flags before release
  const activeDebugFlags = Object.entries(req.debugFlags ?? {})
    .filter(([, enabled]) => Boolean(enabled))
    .map(([name]) => name);
  if (activeDebugFlags.length > 0) {
    throw new ReleaseError(
      "DEBUG_FLAG_FORBIDDEN",
      `Debug flags must be disabled before release: ${activeDebugFlags.join(", ")}`,
    );
  }

  // 2. Enforce --apply-reason for full_stack / frontend
  if (
    (req.appType === "full_stack" || req.appType === "frontend") &&
    (!req.applyReason || req.applyReason.trim().length === 0)
  ) {
    throw new ReleaseError(
      "MISSING_APPLY_REASON",
      `--apply-reason is required for appType=${req.appType}`,
    );
  }

  // 3. Verify G4 token, intentHash, and single-use consumedAtMs
  const expectedIntentHash =
    req.expectedIntentHash ??
    (req.approvalToken.intentHash !== undefined
      ? computeReleaseIntentHash(req)
      : undefined);

  const releaseArgs = [
    "apps",
    "+release-create",
    "--app-id",
    req.appId,
    "--branch",
    req.branch,
  ];
  if (req.appType !== "html" && req.applyReason) {
    releaseArgs.push("--apply-reason", req.applyReason);
  }

  const guardDecision = validateCommandExecution(
    {
      actorProfile: "release_adapter",
      command: "lark-cli",
      args: releaseArgs,
      ericOpenId: req.ericOpenId,
      currentCommitId: req.commitId,
      approvalToken: toGuardToken(req.approvalToken),
      expectedIntentHash,
    },
    nowMs,
  );
  if (!guardDecision.allowed) {
    throw new ReleaseError(mapGuardDenyCode(guardDecision.code), guardDecision.reason);
  }
  if (
    expectedIntentHash !== undefined &&
    req.approvalToken.intentHash !== expectedIntentHash
  ) {
    throw new ReleaseError(
      "INTENT_HASH_MISMATCH",
      "G4 approval token intentHash does not match current release parameters",
    );
  }

  if (deps.ledger) {
    deps.ledger.consumeApprovalToken({
      tokenId: req.approvalToken.tokenId,
      intentHash: req.approvalToken.intentHash ?? expectedIntentHash ?? "",
      actorOpenId: req.ericOpenId,
      nowMs,
    });
  }

  // 4. Handle DB migration if required (separate irreversible confirmation + pre/post verify)
  if (req.dbMigration?.required) {
    if (
      req.dbMigration.irreversible &&
      !req.dbMigration.confirmedByEric &&
      !req.dbMigration.migrationToken
    ) {
      throw new ReleaseError(
        "MIGRATION_CONFIRMATION_REQUIRED",
        "Irreversible DB migration requires Eric's separate confirmation",
      );
    }

    if (deps.verifyMigrationPre) {
      const pre = await deps.verifyMigrationPre();
      if (!pre.ok) {
        throw new ReleaseError(
          "MIGRATION_VERIFY_FAILED",
          `Pre-migration verification failed: ${pre.reason ?? "unknown"}`,
        );
      }
    }

    const migrateArgs = ["apps", "+db-env-migrate", "--app-id", req.appId];
    const migGuard = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: migrateArgs,
        ericOpenId: req.ericOpenId,
        currentCommitId: req.commitId,
        approvalToken: toGuardToken(req.approvalToken),
      },
      nowMs,
    );
    if (!migGuard.allowed) {
      throw new ReleaseError(mapGuardDenyCode(migGuard.code), migGuard.reason);
    }

    const migIntentId = `intent_${randomUUID()}`;
    intentStore.persist({
      intentId: migIntentId,
      taskId: req.taskId,
      appId: req.appId,
      appType: req.appType,
      action: "db_env_migrate",
      status: "INTENT_PERSISTED",
      commitId: req.commitId,
      branch: req.branch,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
    intentStore.update(migIntentId, { status: "DISPATCHING" });
    try {
      await deps.runCli(migrateArgs);
      intentStore.update(migIntentId, { status: "RECONCILED" });
    } catch (err) {
      intentStore.update(migIntentId, {
        status: "RECONCILE_REQUIRED",
        error: err instanceof Error ? err.message : String(err),
      });
      throw new ReleaseError(
        "RECONCILE_REQUIRED",
        `DB migration dispatch failed; reconciliation required before retry: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (deps.verifyMigrationPost) {
      const post = await deps.verifyMigrationPost();
      if (!post.ok) {
        throw new ReleaseError(
          "MIGRATION_VERIFY_FAILED",
          `Post-migration verification failed: ${post.reason ?? "unknown"}`,
        );
      }
    }
  }

  // 5. Check branch drift before pushing
  const revRes = await deps.runGit(["rev-parse", `miaoda/${req.branch}`]);
  const remoteSha = revRes.stdout.trim();
  if (revRes.exitCode === 0 && remoteSha.length > 0 && remoteSha !== req.commitId) {
    throw new ReleaseError(
      "BRANCH_DRIFT",
      `Remote miaoda/${req.branch} (${remoteSha}) drifted from expected commit ${req.commitId}`,
    );
  }

  // 6. Push origin main -> miaoda main:sprint/default
  const originPushRes = await deps.runGit(["push", "origin", "main"]);
  if (originPushRes.exitCode !== 0) {
    throw new ReleaseError(
      "GIT_SYNC_FAILED",
      `Failed pushing origin main: ${originPushRes.stderr || originPushRes.stdout}`,
    );
  }

  const pushIntentId = `intent_${randomUUID()}`;
  const miaodaPushArgs = [
    "-c",
    "http.postBuffer=524288000",
    "push",
    "miaoda",
    `main:${req.branch}`,
  ];
  intentStore.persist({
    intentId: pushIntentId,
    taskId: req.taskId,
    appId: req.appId,
    appType: req.appType,
    action: "git_push_miaoda",
    status: "INTENT_PERSISTED",
    commitId: req.commitId,
    branch: req.branch,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  });
  intentStore.update(pushIntentId, { status: "DISPATCHING" });
  try {
    const pushRes = await deps.runGit(miaodaPushArgs);
    if (pushRes.exitCode !== 0) {
      throw new Error(pushRes.stderr || pushRes.stdout || `exit ${pushRes.exitCode}`);
    }
    intentStore.update(pushIntentId, { status: "RECONCILED" });
  } catch (err) {
    intentStore.update(pushIntentId, {
      status: "RECONCILE_REQUIRED",
      error: err instanceof Error ? err.message : String(err),
    });
    throw new ReleaseError(
      "RECONCILE_REQUIRED",
      `Git push to miaoda failed; reconciliation required: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 7. Persist write intent -> dispatch +release-create (no blind retries on crash)
  const releaseIntentId = `intent_${randomUUID()}`;
  intentStore.persist({
    intentId: releaseIntentId,
    taskId: req.taskId,
    appId: req.appId,
    appType: req.appType,
    action: "release_create",
    status: "INTENT_PERSISTED",
    commitId: req.commitId,
    branch: req.branch,
    applyReason: req.applyReason,
    livingSpecPath: req.livingSpecPath,
    taskSpecPath: req.taskSpecPath,
    specSummary: req.specSummary,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  });

  intentStore.update(releaseIntentId, { status: "DISPATCHING" });
  let releaseId = "";
  try {
    const createRaw = await deps.runCli(releaseArgs);
    releaseId = extractReleaseId(createRaw);
    if (!releaseId) {
      throw new Error("Missing release_id in +release-create response");
    }
  } catch (err) {
    intentStore.update(releaseIntentId, {
      status: "RECONCILE_REQUIRED",
      error: err instanceof Error ? err.message : String(err),
    });
    throw new ReleaseError(
      "RECONCILE_REQUIRED",
      `+release-create outcome unknown; reconcile before retrying: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  intentStore.update(releaseIntentId, {
    status: "RECONCILING",
    releaseId,
  });

  if (deps.ledger) {
    deps.ledger.recordRelease({
      releaseId,
      taskId: req.taskId,
      appId: req.appId,
      commitId: req.commitId,
      branch: req.branch,
      status: "reconciling",
      idempotencyKey: releaseIntentId,
      nowMs,
    });
  }

  return pollAndFinalizeRelease({
    taskId: req.taskId,
    appId: req.appId,
    releaseId,
    expectedCommitId: req.commitId,
    livingSpecPath: req.livingSpecPath,
    taskSpecPath: req.taskSpecPath,
    specSummary: req.specSummary,
    date: req.date,
    intentId: releaseIntentId,
    deps,
  });
}

/**
 * Resumes an in-flight release using ONLY its persisted releaseId.
 * Never calls +release-create.
 */
export async function resumeRelease(
  taskId: string,
  deps: ReleaseDeps,
): Promise<ReleaseResult> {
  const saved = deps.intentStore?.findLatestReleaseIntent(taskId);
  if (!saved || !saved.releaseId) {
    throw new ReleaseError(
      "NO_PERSISTED_RELEASE",
      `No persisted releaseId found for task ${taskId}; reconcile required`,
    );
  }

  return pollAndFinalizeRelease({
    taskId,
    appId: saved.appId,
    releaseId: saved.releaseId,
    expectedCommitId: saved.commitId,
    livingSpecPath: saved.livingSpecPath,
    taskSpecPath: saved.taskSpecPath,
    specSummary: saved.specSummary,
    intentId: saved.intentId,
    deps,
  });
}
