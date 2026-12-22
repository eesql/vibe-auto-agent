import { spawn } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { runInTransaction } from "../ledger/db.js";
import {
  parseCardActionEvent,
  parseUserMessageEvent,
  type ConsumedCardAction,
  type ConsumedUserMessage,
} from "./bot-transport.js";

export interface EventStreamProcess {
  stdout: Readable;
  stderr: Readable;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "close", listener: (code: number | null) => void): this;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type EventDaemonSpawnFn = (
  cmd: string,
  args: string[],
) => EventStreamProcess;

export interface EventDaemonOptions {
  db: DatabaseSync;
  eventKey: "im.message.receive_v1" | "card.action.trigger" | string;
  identity?: "bot" | "user";
  allowedChatIds?: string[];
  allowedUserIds?: string[];
  shutdownGraceMs?: number;
  onUserMessage?: (msg: ConsumedUserMessage, eventId: string) => Promise<void>;
  onCardAction?: (action: ConsumedCardAction, eventId: string) => Promise<void>;
  onError?: (err: unknown) => void;
  spawnFn?: EventDaemonSpawnFn;
}

export interface EventDaemonHandle {
  ready: Promise<void>;
  stop: () => Promise<void>;
}

const defaultSpawnFn: EventDaemonSpawnFn = (cmd, args) =>
  spawn(cmd, args, {
    env: {
      ...process.env,
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }) as unknown as EventStreamProcess;

/**
 * Atomically claims an event_id inside SQLite `processed_events`.
 * Returns `{ duplicate: true }` if the event was already recorded.
 */
export function claimProcessedEvent(
  db: DatabaseSync,
  eventId: string,
  eventType: string,
  nowMs = Date.now(),
): { duplicate: boolean } {
  return runInTransaction(db, () => {
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO processed_events (event_id, event_type, received_at_ms)
         VALUES (?, ?, ?)`,
      )
      .run(eventId, eventType, nowMs);
    return { duplicate: Number(result.changes) === 0 };
  });
}

function extractEventMeta(raw: Record<string, unknown>, fallbackType: string): {
  eventId: string;
  eventType: string;
} {
  const header =
    raw.header && typeof raw.header === "object"
      ? (raw.header as Record<string, unknown>)
      : {};
  const eventId =
    typeof header.event_id === "string" && header.event_id.length > 0
      ? header.event_id
      : typeof raw.event_id === "string" && raw.event_id.length > 0
        ? raw.event_id
        : "";
  const eventType =
    typeof header.event_type === "string" && header.event_type.length > 0
      ? header.event_type
      : typeof raw.event_type === "string" && raw.event_type.length > 0
        ? raw.event_type
        : fallbackType;
  return { eventId, eventType };
}

function isAllowed(value: string, allowlist: string[] | undefined): boolean {
  if (!allowlist || allowlist.length === 0) return true;
  return allowlist.includes(value);
}

/**
 * Starts a persistent `lark-cli event consume` daemon:
 * - Waits for stderr `[event] ready` barrier before resolving `ready`
 * - Deduplicates incoming NDJSON events by `event_id` in SQLite
 * - Enforces optional `allowedChatIds` and `allowedUserIds` before dispatch
 * - Shuts down gracefully via `SIGTERM`
 */
export function startEventDaemon(opts: EventDaemonOptions): EventDaemonHandle {
  const identity = opts.identity ?? "bot";
  const spawnFn = opts.spawnFn ?? defaultSpawnFn;
  const shutdownGraceMs = opts.shutdownGraceMs ?? 5000;

  const args = ["event", "consume", opts.eventKey, "--as", identity];
  const proc = spawnFn("lark-cli", args);

  let closed = false;
  let readySettled = false;
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  let resolveClose!: () => void;
  const closePromise = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });

  let stderrBuf = "";
  proc.stderr.on("data", (chunk: Buffer | string) => {
    stderrBuf += chunk.toString();
    if (!readySettled && stderrBuf.includes("[event] ready")) {
      readySettled = true;
      resolveReady();
    }
  });

  let stdoutBuf = "";
  let dispatchChain = Promise.resolve();

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;

    let parsed: Record<string, unknown>;
    try {
      const val = JSON.parse(trimmed) as unknown;
      if (!val || typeof val !== "object" || Array.isArray(val)) return;
      parsed = val as Record<string, unknown>;
    } catch {
      return;
    }

    const { eventId, eventType } = extractEventMeta(parsed, opts.eventKey);

    if (eventType === "card.action.trigger") {
      const action = parseCardActionEvent(parsed);
      if (
        !isAllowed(action.chatId ?? "", opts.allowedChatIds) ||
        !isAllowed(action.actorOpenId, opts.allowedUserIds)
      ) {
        return;
      }
      if (eventId) {
        const claim = claimProcessedEvent(opts.db, eventId, eventType);
        if (claim.duplicate) return;
      }
      if (opts.onCardAction) {
        await opts.onCardAction(action, eventId);
      }
      return;
    }

    const msg = parseUserMessageEvent(parsed);
    if (
      !isAllowed(msg.chatId, opts.allowedChatIds) ||
      !isAllowed(msg.senderOpenId, opts.allowedUserIds)
    ) {
      return;
    }
    if (eventId) {
      const claim = claimProcessedEvent(opts.db, eventId, eventType);
      if (claim.duplicate) return;
    }
    if (opts.onUserMessage) {
      await opts.onUserMessage(msg, eventId);
    }
  };

  proc.stdout.on("data", (chunk: Buffer | string) => {
    stdoutBuf += chunk.toString();
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? "";
    for (const line of lines) {
      dispatchChain = dispatchChain
        .then(() => processLine(line))
        .catch((err) => {
          opts.onError?.(err);
        });
    }
  });

  proc.on("error", (err) => {
    if (!readySettled) {
      readySettled = true;
      rejectReady(err);
    } else {
      opts.onError?.(err);
    }
  });

  proc.on("close", (code) => {
    closed = true;
    if (!readySettled) {
      readySettled = true;
      rejectReady(
        new Error(
          `event consume exited before ready (code=${String(code)}): ${stderrBuf.trim()}`,
        ),
      );
    }
    resolveClose();
  });

  const stop = async (): Promise<void> => {
    if (!closed) {
      proc.kill("SIGTERM");
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        closePromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, shutdownGraceMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    await dispatchChain;
  };

  return { ready, stop };
}
