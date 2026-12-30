import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExecutionTarget } from "./config.js";

export type SessionStatus =
  | "WAITING_PROJECT"
  | "EVALUATING"
  | "WAITING_FEEDBACK"
  | "SPEC_CONFIRMED"
  | "PLANNING"
  | "PLAN_WAITING_FEEDBACK"
  | "PLAN_CONFIRMED"
  | "DEV_RUNNING"
  | "DEV_WAITING_PR"
  | "PR_CREATED"
  | "PR_MERGED"
  | "RELEASE_PENDING"
  | "RELEASE_RUNNING"
  | "RELEASE_DONE"
  | "CLOSED"
  | "FAILED";

export interface SessionRecord {
  sessionId: string;
  rootMessageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  creatorOpenId: string;
  projectSlug?: string;
  executionTarget?: ExecutionTarget;
  agyConversationId?: string;
  status: SessionStatus;
  topicSlug?: string;
  latestSpecMarkdown?: string;
  confirmedSpecPath?: string;
  confirmedSpecSha256?: string;
  latestPlanMarkdown?: string;
  confirmedPlanPath?: string;
  confirmedPlanSha256?: string;
  worktreePath?: string;
  branchName?: string;
  prUrl?: string;
  latestDevSummary?: string;
  activeCardMessageId?: string;
  pendingInitialMessageJson?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CreateSessionInput {
  sessionId?: string;
  rootMessageId: string;
  chatId: string;
  chatType: "p2p" | "group";
  creatorOpenId: string;
  projectSlug?: string;
  executionTarget?: ExecutionTarget;
  agyConversationId?: string;
  status: SessionStatus;
  topicSlug?: string;
  latestSpecMarkdown?: string;
  activeCardMessageId?: string;
  pendingInitialMessageJson?: string;
  nowMs?: number;
}

export interface TurnRecord {
  turnId: string;
  sessionId: string;
  triggerMessageId: string;
  role: "user" | "assistant";
  promptOrResponse: string;
  durationMs: number;
  tokenUsageJson?: string;
  createdAtMs: number;
}

interface SessionRow {
  session_id: string;
  root_message_id: string;
  chat_id: string;
  chat_type: "p2p" | "group";
  creator_open_id: string;
  project_slug: string | null;
  execution_target: ExecutionTarget | null;
  agy_conversation_id: string | null;
  status: SessionStatus;
  topic_slug: string | null;
  latest_spec_markdown: string | null;
  confirmed_spec_path: string | null;
  confirmed_spec_sha256: string | null;
  latest_plan_markdown: string | null;
  confirmed_plan_path: string | null;
  confirmed_plan_sha256: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  pr_url: string | null;
  latest_dev_summary: string | null;
  active_card_message_id: string | null;
  pending_initial_message_json: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface TurnRow {
  turn_id: string;
  session_id: string;
  trigger_message_id: string;
  role: "user" | "assistant";
  prompt_or_response: string;
  duration_ms: number;
  token_usage_json: string | null;
  created_at_ms: number;
}

function rowToSession(row: SessionRow): SessionRecord {
  return {
    sessionId: row.session_id,
    rootMessageId: row.root_message_id,
    chatId: row.chat_id,
    chatType: row.chat_type,
    creatorOpenId: row.creator_open_id,
    projectSlug: row.project_slug ?? undefined,
    executionTarget: row.execution_target ?? undefined,
    agyConversationId: row.agy_conversation_id ?? undefined,
    status: row.status,
    topicSlug: row.topic_slug ?? undefined,
    latestSpecMarkdown: row.latest_spec_markdown ?? undefined,
    confirmedSpecPath: row.confirmed_spec_path ?? undefined,
    confirmedSpecSha256: row.confirmed_spec_sha256 ?? undefined,
    latestPlanMarkdown: row.latest_plan_markdown ?? undefined,
    confirmedPlanPath: row.confirmed_plan_path ?? undefined,
    confirmedPlanSha256: row.confirmed_plan_sha256 ?? undefined,
    worktreePath: row.worktree_path ?? undefined,
    branchName: row.branch_name ?? undefined,
    prUrl: row.pr_url ?? undefined,
    latestDevSummary: row.latest_dev_summary ?? undefined,
    activeCardMessageId: row.active_card_message_id ?? undefined,
    pendingInitialMessageJson: row.pending_initial_message_json ?? undefined,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function rowToTurn(row: TurnRow): TurnRecord {
  return {
    turnId: row.turn_id,
    sessionId: row.session_id,
    triggerMessageId: row.trigger_message_id,
    role: row.role,
    promptOrResponse: row.prompt_or_response,
    durationMs: row.duration_ms,
    tokenUsageJson: row.token_usage_json ?? undefined,
    createdAtMs: row.created_at_ms,
  };
}

export class BotStore {
  readonly db: DatabaseSync;

  constructor(sqlitePath: string) {
    if (sqlitePath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(sqlitePath)), { recursive: true });
    }
    this.db = new DatabaseSync(sqlitePath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        root_message_id TEXT UNIQUE NOT NULL,
        chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL,
        creator_open_id TEXT NOT NULL,
        project_slug TEXT,
        execution_target TEXT,
        agy_conversation_id TEXT,
        status TEXT NOT NULL,
        topic_slug TEXT,
        latest_spec_markdown TEXT,
        confirmed_spec_path TEXT,
        confirmed_spec_sha256 TEXT,
        latest_plan_markdown TEXT,
        confirmed_plan_path TEXT,
        confirmed_plan_sha256 TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        pr_url TEXT,
        latest_dev_summary TEXT,
        active_card_message_id TEXT,
        pending_initial_message_json TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_active_card
        ON sessions(active_card_message_id);

      CREATE TABLE IF NOT EXISTS turns (
        turn_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        trigger_message_id TEXT NOT NULL,
        role TEXT NOT NULL,
        prompt_or_response TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        token_usage_json TEXT,
        created_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_turns_session_id
        ON turns(session_id, created_at_ms);

      CREATE INDEX IF NOT EXISTS idx_turns_trigger_msg
        ON turns(trigger_message_id);

      CREATE TABLE IF NOT EXISTS processed_events (
        dedup_key TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        received_at_ms INTEGER NOT NULL
      );
    `);

    // Safe idempotent column migration for existing SQLite files created before Plan support
    const cols = this.db
      .prepare("PRAGMA table_info(sessions)")
      .all() as Array<{ name: string }>;
    const existingCols = new Set(cols.map((c) => c.name));
    for (const colName of [
      "latest_plan_markdown",
      "confirmed_plan_path",
      "confirmed_plan_sha256",
      "worktree_path",
      "branch_name",
      "pr_url",
      "latest_dev_summary",
    ]) {
      if (!existingCols.has(colName)) {
        this.db.exec(`ALTER TABLE sessions ADD COLUMN ${colName} TEXT;`);
      }
    }
  }

  close(): void {
    this.db.close();
  }

  claimEvent(
    dedupKey: string,
    eventType: string,
    nowMs = Date.now(),
  ): { duplicate: boolean } {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO processed_events (dedup_key, event_type, received_at_ms)
         VALUES (?, ?, ?)`,
      )
      .run(dedupKey, eventType, nowMs);
    return { duplicate: Number(res.changes) === 0 };
  }

  createSession(input: CreateSessionInput): SessionRecord {
    const nowMs = input.nowMs ?? Date.now();
    const sessionId = input.sessionId ?? crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO sessions (
          session_id, root_message_id, chat_id, chat_type, creator_open_id,
          project_slug, execution_target, agy_conversation_id, status,
          topic_slug, latest_spec_markdown, active_card_message_id,
          pending_initial_message_json, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        input.rootMessageId,
        input.chatId,
        input.chatType,
        input.creatorOpenId,
        input.projectSlug ?? null,
        input.executionTarget ?? null,
        input.agyConversationId ?? null,
        input.status,
        input.topicSlug ?? null,
        input.latestSpecMarkdown ?? null,
        input.activeCardMessageId ?? null,
        input.pendingInitialMessageJson ?? null,
        nowMs,
        nowMs,
      );
    return this.getSession(sessionId)!;
  }

  getSession(sessionId: string): SessionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as SessionRow | undefined;
    return row ? rowToSession(row) : undefined;
  }

  findSessionByRootMessage(rootMessageId: string): SessionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE root_message_id = ?")
      .get(rootMessageId) as SessionRow | undefined;
    return row ? rowToSession(row) : undefined;
  }

  findSessionByMessageId(messageId: string): SessionRecord | undefined {
    const direct = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE root_message_id = ? OR active_card_message_id = ?
         LIMIT 1`,
      )
      .get(messageId, messageId) as SessionRow | undefined;
    if (direct) return rowToSession(direct);

    const viaTurn = this.db
      .prepare(
        `SELECT s.* FROM sessions s
         INNER JOIN turns t ON t.session_id = s.session_id
         WHERE t.trigger_message_id = ?
         LIMIT 1`,
      )
      .get(messageId) as SessionRow | undefined;
    return viaTurn ? rowToSession(viaTurn) : undefined;
  }

  updateSession(
    sessionId: string,
    patch: Partial<Omit<SessionRecord, "sessionId" | "createdAtMs">>,
  ): SessionRecord {
    const existing = this.getSession(sessionId);
    if (!existing) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    const merged: SessionRecord = {
      ...existing,
      ...patch,
      updatedAtMs: patch.updatedAtMs ?? Date.now(),
    };
    this.db
      .prepare(
        `UPDATE sessions SET
          project_slug = ?,
          execution_target = ?,
          agy_conversation_id = ?,
          status = ?,
          topic_slug = ?,
          latest_spec_markdown = ?,
          confirmed_spec_path = ?,
          confirmed_spec_sha256 = ?,
          latest_plan_markdown = ?,
          confirmed_plan_path = ?,
          confirmed_plan_sha256 = ?,
          worktree_path = ?,
          branch_name = ?,
          pr_url = ?,
          latest_dev_summary = ?,
          active_card_message_id = ?,
          pending_initial_message_json = ?,
          updated_at_ms = ?
         WHERE session_id = ?`,
      )
      .run(
        merged.projectSlug ?? null,
        merged.executionTarget ?? null,
        merged.agyConversationId ?? null,
        merged.status,
        merged.topicSlug ?? null,
        merged.latestSpecMarkdown ?? null,
        merged.confirmedSpecPath ?? null,
        merged.confirmedSpecSha256 ?? null,
        merged.latestPlanMarkdown ?? null,
        merged.confirmedPlanPath ?? null,
        merged.confirmedPlanSha256 ?? null,
        merged.worktreePath ?? null,
        merged.branchName ?? null,
        merged.prUrl ?? null,
        merged.latestDevSummary ?? null,
        merged.activeCardMessageId ?? null,
        merged.pendingInitialMessageJson ?? null,
        merged.updatedAtMs,
        sessionId,
      );
    return this.getSession(sessionId)!;
  }

  appendTurn(turn: Omit<TurnRecord, "turnId">): TurnRecord {
    const turnId = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO turns (
          turn_id, session_id, trigger_message_id, role,
          prompt_or_response, duration_ms, token_usage_json, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        turnId,
        turn.sessionId,
        turn.triggerMessageId,
        turn.role,
        turn.promptOrResponse,
        turn.durationMs,
        turn.tokenUsageJson ?? null,
        turn.createdAtMs,
      );
    return { turnId, ...turn };
  }

  listTurns(sessionId: string): TurnRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM turns WHERE session_id = ? ORDER BY created_at_ms ASC, rowid ASC",
      )
      .all(sessionId) as unknown as TurnRow[];
    return rows.map(rowToTurn);
  }
}
