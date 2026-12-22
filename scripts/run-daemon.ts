import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, type AppConfig } from "../src/config/schema.js";
import { openLedgerDb } from "../src/ledger/db.js";
import {
  startEventDaemon,
  type EventDaemonHandle,
  type EventDaemonOptions,
} from "../src/feishu/event-daemon.js";

export interface DaemonBootstrapOptions {
  env?: NodeJS.ProcessEnv;
  eventKey?: EventDaemonOptions["eventKey"];
  onUserMessage?: EventDaemonOptions["onUserMessage"];
  onCardAction?: EventDaemonOptions["onCardAction"];
  onError?: EventDaemonOptions["onError"];
  spawnFn?: EventDaemonOptions["spawnFn"];
}

export interface RunningDaemon {
  config: AppConfig;
  handle: EventDaemonHandle;
  shutdown: () => Promise<void>;
}

/**
 * Validates that production daemon startup has at least one explicit allowlist
 * configured so it never runs fail-open against arbitrary chats or users.
 */
export function assertDaemonAllowlist(config: AppConfig): void {
  if (
    config.allowedChatIds.length === 0 &&
    config.allowedUserIds.length === 0
  ) {
    throw new Error(
      "Refusing to start event daemon with empty allowlists: set ALLOWED_CHAT_IDS and/or ALLOWED_USER_IDS",
    );
  }
}

/**
 * Bootstraps the single-concurrency Feishu event consume daemon using
 * SQLite WAL persistence and strict allowlist enforcement.
 */
export async function bootstrapDaemon(
  opts: DaemonBootstrapOptions = {},
): Promise<RunningDaemon> {
  const config = loadConfig(opts.env ?? process.env);
  assertDaemonAllowlist(config);

  const db = openLedgerDb(config.sqlitePath);
  const handle = startEventDaemon({
    db,
    eventKey: opts.eventKey ?? "im.message.receive_v1",
    identity: "bot",
    allowedChatIds: config.allowedChatIds,
    allowedUserIds: config.allowedUserIds,
    onUserMessage: opts.onUserMessage,
    onCardAction: opts.onCardAction,
    onError:
      opts.onError ??
      ((err) => {
        console.error("[vibe-daemon] handler error:", err);
      }),
    spawnFn: opts.spawnFn,
  });

  let closed = false;
  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await handle.stop();
    db.close();
  };

  return { config, handle, shutdown };
}

const isCliEntry =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isCliEntry) {
  bootstrapDaemon()
    .then(async ({ config, handle, shutdown }) => {
      const onSignal = (signal: NodeJS.Signals) => {
        console.log(`[vibe-daemon] received ${signal}, shutting down gracefully...`);
        shutdown()
          .then(() => process.exit(0))
          .catch((err) => {
            console.error("[vibe-daemon] shutdown error:", err);
            process.exit(1);
          });
      };

      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);

      await handle.ready;
      console.log(
        `[vibe-daemon] ready (sqlite=${config.sqlitePath}, reviewMode=${config.reviewMode}, chats=${config.allowedChatIds.length}, users=${config.allowedUserIds.length})`,
      );
    })
    .catch((err) => {
      console.error("[vibe-daemon] startup failed:", err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
