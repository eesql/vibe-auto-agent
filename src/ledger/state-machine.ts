import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { openLedgerDb, runInTransaction } from "./db.js";

export const WORKFLOW_STATES = [
  "INTAKE",
  "WAITING_AUTH",
  "TRIAGING",
  "ESCALATED_TO_HUMAN",
  "SPEC_DRAFTING",
  "WAIT_SPEC_CONFIRM",
  "PLANNING",
  "WAIT_PLAN_CONFIRM",
  "IMPLEMENTING",
  "VERIFYING",
  "ADV_REVIEW",
  "WAIT_PREVIEW_ACCEPT",
  "WAIT_RELEASE_APPROVAL",
  "RELEASING",
  "WAIT_SERVER_APPROVAL",
  "POST_RELEASE_VERIFY",
  "CANARY_WATCH",
  "ROLLING_BACK",
  "DONE",
  "FAILED_OR_ROLLBACK",
] as const;

export type WorkflowState = (typeof WORKFLOW_STATES)[number];
export type TaskLevel = "light" | "medium" | "heavy";
export type ReleaseProfile = "mvp" | "v1";
export type GateName = "G1" | "G2" | "G3" | "G4";

export const G4_TOKEN_TTL_MS = 30 * 60 * 1000;

const TERMINAL_STATES = new Set<WorkflowState>([
  "ESCALATED_TO_HUMAN",
  "DONE",
  "FAILED_OR_ROLLBACK",
]);

const ALLOWED_TRANSITIONS: Record<WorkflowState, readonly WorkflowState[]> = {
  INTAKE: ["TRIAGING", "WAITING_AUTH", "FAILED_OR_ROLLBACK"],
  WAITING_AUTH: [], // Dynamically governed by task.resumeState
  TRIAGING: [
    "ESCALATED_TO_HUMAN",
    "SPEC_DRAFTING",
    "WAITING_AUTH",
    "FAILED_OR_ROLLBACK",
  ],
  ESCALATED_TO_HUMAN: [],
  SPEC_DRAFTING: ["WAIT_SPEC_CONFIRM", "WAITING_AUTH", "FAILED_OR_ROLLBACK"],
  WAIT_SPEC_CONFIRM: [
    "SPEC_DRAFTING",
    "PLANNING",
    "IMPLEMENTING",
    "WAITING_AUTH",
    "FAILED_OR_ROLLBACK",
  ],
  PLANNING: ["WAIT_PLAN_CONFIRM", "WAITING_AUTH", "FAILED_OR_ROLLBACK"],
  WAIT_PLAN_CONFIRM: [
    "PLANNING",
    "IMPLEMENTING",
    "WAITING_AUTH",
    "FAILED_OR_ROLLBACK",
  ],
  IMPLEMENTING: ["VERIFYING", "WAITING_AUTH", "FAILED_OR_ROLLBACK"],
  VERIFYING: [
    "ADV_REVIEW",
    "IMPLEMENTING",
    "WAITING_AUTH",
    "FAILED_OR_ROLLBACK",
  ],
  ADV_REVIEW: [
    "WAIT_PREVIEW_ACCEPT",
    "IMPLEMENTING",
    "WAITING_AUTH",
    "FAILED_OR_ROLLBACK",
  ],
  WAIT_PREVIEW_ACCEPT: [
    "WAIT_RELEASE_APPROVAL",
    "IMPLEMENTING",
    "WAITING_AUTH",
    "FAILED_OR_ROLLBACK",
  ],
  WAIT_RELEASE_APPROVAL: [
    "RELEASING",
    "IMPLEMENTING",
    "WAITING_AUTH",
    "FAILED_OR_ROLLBACK",
  ],
  RELEASING: [
    "WAIT_SERVER_APPROVAL",
    "POST_RELEASE_VERIFY",
    "WAITING_AUTH",
    "FAILED_OR_ROLLBACK",
  ],
  WAIT_SERVER_APPROVAL: ["RELEASING", "WAITING_AUTH", "FAILED_OR_ROLLBACK"],
  POST_RELEASE_VERIFY: [
    "DONE",
    "CANARY_WATCH",
    "ROLLING_BACK",
    "WAITING_AUTH",
    "FAILED_OR_ROLLBACK",
  ],
  CANARY_WATCH: [
    "DONE",
    "ROLLING_BACK",
    "WAITING_AUTH",
    "FAILED_OR_ROLLBACK",
  ],
  ROLLING_BACK: [
    "POST_RELEASE_VERIFY",
    "WAITING_AUTH",
    "FAILED_OR_ROLLBACK",
  ],
  DONE: [],
  FAILED_OR_ROLLBACK: [],
};

export interface TaskRecord {
  taskId: string;
  appId: string;
  title: string;
  requesterOpenId: string;
  state: WorkflowState;
  resumeState: WorkflowState | null;
  level: TaskLevel | null;
  releaseProfile: ReleaseProfile;
  specPath: string | null;
  planPath: string | null;
  version: number;
  metadata: Record<string, unknown>;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CreateTaskInput {
  taskId: string;
  appId: string;
  title: string;
  requesterOpenId: string;
  releaseProfile?: ReleaseProfile;
  nowMs?: number;
}

export interface TransitionPatch {
  level?: TaskLevel;
  specPath?: string;
  planPath?: string;
  gateApproved?: GateName;
  matchedRedlines?: string[];
  actorOpenId?: string;
  nowMs?: number;
  [key: string]: unknown;
}

export interface ApprovalTokenRecord {
  tokenId: string;
  taskId: string;
  gate: GateName;
  approverOpenId: string;
  commitId: string | null;
  intentHash: string;
  issuedAtMs: number;
  expiresAtMs: number;
  consumedAtMs: number | null;
  consumedByOpenId: string | null;
  messageId: string | null;
}

export interface IssueApprovalTokenInput {
  tokenId?: string;
  taskId: string;
  gate: GateName;
  approverOpenId: string;
  commitId?: string;
  intentHash?: string;
  issuedAtMs?: number;
  ttlMs?: number;
  messageId?: string;
}

export interface ConsumeApprovalTokenInput {
  tokenId: string;
  intentHash: string;
  actorOpenId?: string;
  nowMs?: number;
}

export interface ReleaseRecord {
  releaseId: string;
  taskId: string;
  appId: string;
  commitId: string;
  branch: string;
  status: string;
  idempotencyKey: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface RecordReleaseInput {
  releaseId: string;
  taskId: string;
  appId: string;
  commitId: string;
  branch: string;
  status: string;
  idempotencyKey: string;
  nowMs?: number;
}

export interface AppendAuditInput {
  taskId: string;
  eventType: string;
  actorOpenId?: string;
  fromState?: WorkflowState | null;
  toState?: WorkflowState | null;
  payload?: Record<string, unknown>;
  nowMs?: number;
}

export interface AuditLogRecord {
  id: number;
  taskId: string;
  actorOpenId: string | null;
  eventType: string;
  fromState: WorkflowState | null;
  toState: WorkflowState | null;
  payload: Record<string, unknown>;
  createdAtMs: number;
}

export interface BaseOutboxRecord {
  taskId: string;
  version: number;
  payloadJson: string;
  status: "pending" | "synced";
  attempts: number;
  lastError: string | null;
  updatedAtMs: number;
}

interface TaskRow {
  task_id: string;
  app_id: string;
  title: string;
  requester_open_id: string;
  state: string;
  resume_state: string | null;
  level: string | null;
  release_profile: string;
  spec_path: string | null;
  plan_path: string | null;
  version: number;
  metadata_json: string;
  created_at_ms: number;
  updated_at_ms: number;
}

interface ApprovalTokenRow {
  token_id: string;
  task_id: string;
  gate: string;
  approver_open_id: string;
  commit_id: string | null;
  intent_hash: string;
  issued_at_ms: number;
  expires_at_ms: number;
  consumed_at_ms: number | null;
  consumed_by_open_id: string | null;
  message_id: string | null;
}

interface ReleaseRow {
  release_id: string;
  task_id: string;
  app_id: string;
  commit_id: string;
  branch: string;
  status: string;
  idempotency_key: string;
  created_at_ms: number;
  updated_at_ms: number;
}

interface AuditLogRow {
  id: number;
  task_id: string;
  actor_open_id: string | null;
  event_type: string;
  from_state: string | null;
  to_state: string | null;
  payload_json: string;
  created_at_ms: number;
}

interface BaseOutboxRow {
  task_id: string;
  version: number;
  payload_json: string;
  status: string;
  attempts: number;
  last_error: string | null;
  updated_at_ms: number;
}

function mapTaskRow(row: TaskRow): TaskRecord {
  return {
    taskId: row.task_id,
    appId: row.app_id,
    title: row.title,
    requesterOpenId: row.requester_open_id,
    state: row.state as WorkflowState,
    resumeState: (row.resume_state as WorkflowState | null) ?? null,
    level: (row.level as TaskLevel | null) ?? null,
    releaseProfile: row.release_profile as ReleaseProfile,
    specPath: row.spec_path,
    planPath: row.plan_path,
    version: row.version,
    metadata: JSON.parse(row.metadata_json) as Record<string, unknown>,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function mapTokenRow(row: ApprovalTokenRow): ApprovalTokenRecord {
  return {
    tokenId: row.token_id,
    taskId: row.task_id,
    gate: row.gate as GateName,
    approverOpenId: row.approver_open_id,
    commitId: row.commit_id,
    intentHash: row.intent_hash,
    issuedAtMs: row.issued_at_ms,
    expiresAtMs: row.expires_at_ms,
    consumedAtMs: row.consumed_at_ms,
    consumedByOpenId: row.consumed_by_open_id,
    messageId: row.message_id,
  };
}

function deriveDefaultIntentHash(input: IssueApprovalTokenInput, issuedAtMs: number): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        taskId: input.taskId,
        gate: input.gate,
        approverOpenId: input.approverOpenId,
        commitId: input.commitId ?? null,
        issuedAtMs,
      }),
    )
    .digest("hex");
}

/**
 * Transactional SQLite 20-state workflow ledger and transition engine.
 */
export class LedgerStore {
  readonly db: DatabaseSync;

  constructor(dbPath = ".vibe-state/ledger.sqlite") {
    this.db = openLedgerDb(dbPath);
  }

  close(): void {
    this.db.close();
  }

  createTask(input: CreateTaskInput): TaskRecord {
    const nowMs = input.nowMs ?? Date.now();
    const releaseProfile = input.releaseProfile ?? "mvp";

    return runInTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO tasks (
            task_id, app_id, title, requester_open_id, state, resume_state,
            level, release_profile, spec_path, plan_path, version, metadata_json,
            created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, 'INTAKE', NULL, NULL, ?, NULL, NULL, 1, '{}', ?, ?)`,
        )
        .run(
          input.taskId,
          input.appId,
          input.title,
          input.requesterOpenId,
          releaseProfile,
          nowMs,
          nowMs,
        );

      this.appendAuditInternal({
        taskId: input.taskId,
        actorOpenId: input.requesterOpenId,
        eventType: "TASK_CREATED",
        fromState: null,
        toState: "INTAKE",
        payload: { appId: input.appId, releaseProfile },
        nowMs,
      });

      return this.getTaskOrThrow(input.taskId);
    });
  }

  getTask(taskId: string): TaskRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE task_id = ?")
      .get(taskId) as TaskRow | undefined;
    return row ? mapTaskRow(row) : undefined;
  }

  private getTaskOrThrow(taskId: string): TaskRecord {
    const task = this.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }
    return task;
  }

  transition(
    taskId: string,
    toState: WorkflowState,
    patch: TransitionPatch = {},
  ): TaskRecord {
    const nowMs = patch.nowMs ?? Date.now();

    return runInTransaction(this.db, () => {
      const current = this.getTaskOrThrow(taskId);
      const fromState = current.state;

      if (TERMINAL_STATES.has(fromState)) {
        throw new Error(
          `Illegal transition from terminal state ${fromState} to ${toState}`,
        );
      }

      if (fromState === "WAITING_AUTH") {
        const expectedResume = current.resumeState ?? "INTAKE";
        if (toState !== expectedResume && toState !== "FAILED_OR_ROLLBACK") {
          throw new Error(
            `Illegal transition from WAITING_AUTH to ${toState}: must return to resume_state ${expectedResume}`,
          );
        }
      } else {
        const allowed = ALLOWED_TRANSITIONS[fromState];
        if (!allowed.includes(toState)) {
          throw new Error(
            `Illegal transition from ${fromState} to ${toState}`,
          );
        }
      }

      const nextLevel = patch.level ?? current.level;

      // Q1 Option A: Only light tasks may skip PLANNING and go directly to IMPLEMENTING
      if (fromState === "WAIT_SPEC_CONFIRM" && toState === "IMPLEMENTING") {
        if (nextLevel !== "light") {
          throw new Error(
            `Illegal transition from WAIT_SPEC_CONFIRM to IMPLEMENTING for level=${String(nextLevel)}: must transition to PLANNING first`,
          );
        }
      }

      // Heavy tasks must escalate and cannot enter SPEC_DRAFTING
      if (fromState === "TRIAGING" && toState === "SPEC_DRAFTING") {
        if (nextLevel === "heavy") {
          throw new Error(
            "Illegal transition: heavy task must escalate to ESCALATED_TO_HUMAN",
          );
        }
      }

      // Release profile gate: CANARY_WATCH and ROLLING_BACK require v1 profile
      if (
        (toState === "CANARY_WATCH" || toState === "ROLLING_BACK") &&
        current.releaseProfile !== "v1"
      ) {
        throw new Error(
          `Illegal transition to ${toState} under releaseProfile=${current.releaseProfile}`,
        );
      }

      let nextResumeState = current.resumeState;
      if (toState === "WAITING_AUTH") {
        nextResumeState = fromState;
      } else if (fromState === "WAITING_AUTH") {
        nextResumeState = null;
      }

      const nextSpecPath = patch.specPath ?? current.specPath;
      const nextPlanPath = patch.planPath ?? current.planPath;
      const mergedMetadata: Record<string, unknown> = { ...current.metadata };
      for (const [key, value] of Object.entries(patch)) {
        if (
          key !== "level" &&
          key !== "specPath" &&
          key !== "planPath" &&
          key !== "actorOpenId" &&
          key !== "nowMs" &&
          value !== undefined
        ) {
          mergedMetadata[key] = value;
        }
      }

      this.db
        .prepare(
          `UPDATE tasks
           SET state = ?,
               resume_state = ?,
               level = ?,
               spec_path = ?,
               plan_path = ?,
               version = version + 1,
               metadata_json = ?,
               updated_at_ms = ?
           WHERE task_id = ?`,
        )
        .run(
          toState,
          nextResumeState,
          nextLevel,
          nextSpecPath,
          nextPlanPath,
          JSON.stringify(mergedMetadata),
          nowMs,
          taskId,
        );

      this.appendAuditInternal({
        taskId,
        actorOpenId: patch.actorOpenId,
        eventType: "STATE_TRANSITION",
        fromState,
        toState,
        payload: patch,
        nowMs,
      });

      return this.getTaskOrThrow(taskId);
    });
  }

  issueApprovalToken(input: IssueApprovalTokenInput): ApprovalTokenRecord {
    const issuedAtMs = input.issuedAtMs ?? Date.now();
    const ttlMs = input.ttlMs ?? G4_TOKEN_TTL_MS;
    const expiresAtMs = issuedAtMs + ttlMs;
    const tokenId = input.tokenId ?? `tok_${randomUUID()}`;
    const intentHash =
      input.intentHash ?? deriveDefaultIntentHash(input, issuedAtMs);

    return runInTransaction(this.db, () => {
      this.getTaskOrThrow(input.taskId);
      this.db
        .prepare(
          `INSERT INTO approval_tokens (
            token_id, task_id, gate, approver_open_id, commit_id,
            intent_hash, issued_at_ms, expires_at_ms, consumed_at_ms,
            consumed_by_open_id, message_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        )
        .run(
          tokenId,
          input.taskId,
          input.gate,
          input.approverOpenId,
          input.commitId ?? null,
          intentHash,
          issuedAtMs,
          expiresAtMs,
          input.messageId ?? null,
        );

      this.appendAuditInternal({
        taskId: input.taskId,
        actorOpenId: input.approverOpenId,
        eventType: "APPROVAL_TOKEN_ISSUED",
        payload: {
          tokenId,
          gate: input.gate,
          commitId: input.commitId ?? null,
          expiresAtMs,
        },
        nowMs: issuedAtMs,
      });

      const row = this.db
        .prepare("SELECT * FROM approval_tokens WHERE token_id = ?")
        .get(tokenId) as unknown as ApprovalTokenRow;
      return mapTokenRow(row);
    });
  }

  consumeApprovalToken(input: ConsumeApprovalTokenInput): ApprovalTokenRecord {
    const nowMs = input.nowMs ?? Date.now();

    return runInTransaction(this.db, () => {
      const row = this.db
        .prepare("SELECT * FROM approval_tokens WHERE token_id = ?")
        .get(input.tokenId) as ApprovalTokenRow | undefined;

      if (!row) {
        throw new Error(`Approval token not found: ${input.tokenId}`);
      }
      if (row.consumed_at_ms !== null) {
        throw new Error(`Approval token already consumed: ${input.tokenId}`);
      }
      if (nowMs > row.expires_at_ms) {
        throw new Error(`Approval token expired: ${input.tokenId}`);
      }
      if (input.intentHash !== row.intent_hash) {
        throw new Error(
          `Approval token intent_hash mismatch for ${input.tokenId}`,
        );
      }
      if (
        input.actorOpenId !== undefined &&
        input.actorOpenId !== row.approver_open_id
      ) {
        throw new Error(
          `Approval token actor mismatch: expected ${row.approver_open_id}, got ${input.actorOpenId}`,
        );
      }

      this.db
        .prepare(
          `UPDATE approval_tokens
           SET consumed_at_ms = ?, consumed_by_open_id = ?
           WHERE token_id = ? AND consumed_at_ms IS NULL`,
        )
        .run(nowMs, input.actorOpenId ?? row.approver_open_id, input.tokenId);

      this.appendAuditInternal({
        taskId: row.task_id,
        actorOpenId: input.actorOpenId ?? row.approver_open_id,
        eventType: "APPROVAL_TOKEN_CONSUMED",
        payload: { tokenId: input.tokenId, gate: row.gate },
        nowMs,
      });

      const updated = this.db
        .prepare("SELECT * FROM approval_tokens WHERE token_id = ?")
        .get(input.tokenId) as unknown as ApprovalTokenRow;
      return mapTokenRow(updated);
    });
  }

  acquireReleaseLock(
    appId: string,
    taskId: string,
    nowMs = Date.now(),
  ): boolean {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO release_locks (app_id, task_id, acquired_at_ms, reconciled_at_ms)
         VALUES (?, ?, ?, NULL)`,
      )
      .run(appId, taskId, nowMs);
    return Number(result.changes) === 1;
  }

  releaseReleaseLock(appId: string, taskId: string): boolean {
    const result = this.db
      .prepare("DELETE FROM release_locks WHERE app_id = ? AND task_id = ?")
      .run(appId, taskId);
    return Number(result.changes) > 0;
  }

  /**
   * Reclaims a release lock after process interruption ONLY when reconciliation
   * has been explicitly confirmed (`reconciled === true`).
   */
  reconcileReleaseLock(
    appId: string,
    expectedTaskId: string,
    reconciled: boolean,
    nowMs = Date.now(),
  ): boolean {
    if (!reconciled) {
      return false;
    }
    return runInTransaction(this.db, () => {
      const result = this.db
        .prepare("DELETE FROM release_locks WHERE app_id = ? AND task_id = ?")
        .run(appId, expectedTaskId);
      const deleted = Number(result.changes) > 0;
      if (deleted) {
        this.appendAuditInternal({
          taskId: expectedTaskId,
          eventType: "RELEASE_LOCK_RECLAIMED",
          payload: { appId, reconciled: true },
          nowMs,
        });
      }
      return deleted;
    });
  }

  appendAudit(input: AppendAuditInput): void {
    runInTransaction(this.db, () => {
      this.appendAuditInternal(input);
    });
  }

  private appendAuditInternal(input: AppendAuditInput): void {
    const nowMs = input.nowMs ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO audit_logs (
          task_id, actor_open_id, event_type, from_state, to_state,
          payload_json, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.taskId,
        input.actorOpenId ?? null,
        input.eventType,
        input.fromState ?? null,
        input.toState ?? null,
        JSON.stringify(input.payload ?? {}),
        nowMs,
      );
  }

  getAuditLogs(taskId: string): AuditLogRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM audit_logs WHERE task_id = ? ORDER BY id ASC")
      .all(taskId) as unknown as AuditLogRow[];
    return rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      actorOpenId: row.actor_open_id,
      eventType: row.event_type,
      fromState: (row.from_state as WorkflowState | null) ?? null,
      toState: (row.to_state as WorkflowState | null) ?? null,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      createdAtMs: row.created_at_ms,
    }));
  }

  recordRelease(input: RecordReleaseInput): ReleaseRecord {
    const nowMs = input.nowMs ?? Date.now();
    return runInTransaction(this.db, () => {
      this.getTaskOrThrow(input.taskId);
      this.db
        .prepare(
          `INSERT INTO releases (
            release_id, task_id, app_id, commit_id, branch, status,
            idempotency_key, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(release_id) DO UPDATE SET
            status = excluded.status,
            updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          input.releaseId,
          input.taskId,
          input.appId,
          input.commitId,
          input.branch,
          input.status,
          input.idempotencyKey,
          nowMs,
          nowMs,
        );

      const row = this.db
        .prepare("SELECT * FROM releases WHERE release_id = ?")
        .get(input.releaseId) as unknown as ReleaseRow;
      return {
        releaseId: row.release_id,
        taskId: row.task_id,
        appId: row.app_id,
        commitId: row.commit_id,
        branch: row.branch,
        status: row.status,
        idempotencyKey: row.idempotency_key,
        createdAtMs: row.created_at_ms,
        updatedAtMs: row.updated_at_ms,
      };
    });
  }

  /**
   * Enqueues a task snapshot in the Base outbox only if its version is >= the
   * currently stored version, preventing stale snapshots from overwriting newer state.
   */
  enqueueBaseOutbox(task: TaskRecord, nowMs = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO base_outbox (
          task_id, version, payload_json, status, attempts, last_error, updated_at_ms
        ) VALUES (?, ?, ?, 'pending', 0, NULL, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          version = excluded.version,
          payload_json = excluded.payload_json,
          status = 'pending',
          updated_at_ms = excluded.updated_at_ms
        WHERE excluded.version >= base_outbox.version`,
      )
      .run(task.taskId, task.version, JSON.stringify(task), nowMs);
  }

  getPendingBaseOutbox(): BaseOutboxRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM base_outbox WHERE status = 'pending' ORDER BY updated_at_ms ASC",
      )
      .all() as unknown as BaseOutboxRow[];
    return rows.map((row) => ({
      taskId: row.task_id,
      version: row.version,
      payloadJson: row.payload_json,
      status: row.status as "pending" | "synced",
      attempts: row.attempts,
      lastError: row.last_error,
      updatedAtMs: row.updated_at_ms,
    }));
  }

  markBaseOutboxSynced(
    taskId: string,
    version: number,
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare(
        `UPDATE base_outbox
         SET status = 'synced', last_error = NULL, updated_at_ms = ?
         WHERE task_id = ? AND version <= ?`,
      )
      .run(nowMs, taskId, version);
  }

  markBaseOutboxFailed(
    taskId: string,
    version: number,
    errorMessage: string,
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare(
        `UPDATE base_outbox
         SET status = 'pending',
             attempts = attempts + 1,
             last_error = ?,
             updated_at_ms = ?
         WHERE task_id = ? AND version = ?`,
      )
      .run(errorMessage, nowMs, taskId, version);
  }
}
