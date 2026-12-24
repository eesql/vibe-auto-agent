import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { BotStore } from "../db.js";
import {
  parseCardActionEvent,
  parseImMessageEvent,
  type ParsedCardAction,
  type ParsedImMessage,
} from "./event-parser.js";

export interface ChildStreamProcess {
  stdin: Writable | null;
  stdout: Readable;
  stderr: Readable;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "close", listener: (code: number | null) => void): this;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type DaemonSpawnFn = (
  cmd: string,
  args: string[],
) => ChildStreamProcess;

export interface DualDaemonOptions {
  store: BotStore;
  larkBin?: string;
  onMessage: (msg: ParsedImMessage) => Promise<void>;
  onCardAction: (action: ParsedCardAction) => Promise<void>;
  onError?: (err: unknown) => void;
  spawnFn?: DaemonSpawnFn;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  shutdownGraceMs?: number;
}

export interface DualDaemonHandle {
  ready: Promise<void>;
  stop: () => Promise<void>;
}

/**
 * Default spawner uses `stdio: ["pipe", "pipe", "pipe"]` and intentionally leaves
 * `stdin` open so unbounded `lark-cli event consume` never exits on stdin EOF.
 */
const defaultSpawnFn: DaemonSpawnFn = (cmd, args) =>
  spawn(cmd, args, {
    env: {
      ...process.env,
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
    },
    stdio: ["pipe", "pipe", "pipe"],
  }) as unknown as ChildStreamProcess;

interface SupervisedConsumer {
  ready: Promise<void>;
  stop: () => Promise<void>;
}

function startSupervisedConsumer(opts: {
  eventKey: "im.message.receive_v1" | "card.action.trigger";
  larkBin: string;
  spawnFn: DaemonSpawnFn;
  baseBackoffMs: number;
  maxBackoffMs: number;
  shutdownGraceMs: number;
  onLine: (parsed: Record<string, unknown>) => Promise<void>;
  onError?: (err: unknown) => void;
}): SupervisedConsumer {
  let stopping = false;
  let attempt = 0;
  let currentProc: ChildStreamProcess | undefined;
  let currentClosed = true;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let closeResolver: (() => void) | undefined;
  let currentClosePromise: Promise<void> = Promise.resolve();
  let dispatchChain = Promise.resolve();

  let initialReadySettled = false;
  let resolveInitialReady!: () => void;
  let rejectInitialReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveInitialReady = resolve;
    rejectInitialReady = reject;
  });

  const launch = () => {
    if (stopping) return;
    const args = ["event", "consume", opts.eventKey, "--as", "bot"];
    const proc = opts.spawnFn(opts.larkBin, args);
    currentProc = proc;
    currentClosed = false;
    currentClosePromise = new Promise<void>((resolve) => {
      closeResolver = resolve;
    });

    let stderrBuf = "";
    let stdoutBuf = "";
    let becameReady = false;

    proc.stderr.on("data", (chunk: Buffer | string) => {
      stderrBuf += chunk.toString();
      if (!becameReady && stderrBuf.includes("[event] ready")) {
        becameReady = true;
        attempt = 0;
        if (!initialReadySettled) {
          initialReadySettled = true;
          resolveInitialReady();
        }
      }
    });

    proc.stdout.on("data", (chunk: Buffer | string) => {
      stdoutBuf += chunk.toString();
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        let parsed: Record<string, unknown>;
        try {
          const val = JSON.parse(trimmed) as unknown;
          if (!val || typeof val !== "object" || Array.isArray(val)) continue;
          parsed = val as Record<string, unknown>;
        } catch {
          continue;
        }
        dispatchChain = dispatchChain
          .then(() => opts.onLine(parsed))
          .catch((err) => {
            opts.onError?.(err);
          });
      }
    });

    proc.on("error", (err) => {
      if (!initialReadySettled) {
        initialReadySettled = true;
        rejectInitialReady(err);
      } else {
        opts.onError?.(err);
      }
    });

    proc.on("close", (code) => {
      currentClosed = true;
      closeResolver?.();

      if (stopping) {
        return;
      }

      if (!initialReadySettled) {
        initialReadySettled = true;
        rejectInitialReady(
          new Error(
            `${opts.eventKey} exited before ready (code=${String(code)}): ${stderrBuf.trim()}`,
          ),
        );
        return;
      }

      const delayMs = Math.min(
        opts.baseBackoffMs * 2 ** attempt,
        opts.maxBackoffMs,
      );
      attempt += 1;
      opts.onError?.(
        new Error(
          `${opts.eventKey} exited unexpectedly (code=${String(code)}); restarting in ${delayMs}ms`,
        ),
      );
      restartTimer = setTimeout(() => {
        restartTimer = undefined;
        launch();
      }, delayMs);
    });
  };

  launch();

  const stop = async (): Promise<void> => {
    stopping = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
    if (currentProc && !currentClosed) {
      currentProc.kill("SIGTERM");
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        currentClosePromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, opts.shutdownGraceMs);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (timedOut && !currentClosed) {
        currentProc.kill("SIGKILL");
      }
    }
    await dispatchChain;
  };

  return { ready, stop };
}

/**
 * Starts two supervised `lark-cli event consume --as bot` subprocesses
 * (`im.message.receive_v1` and `card.action.trigger`) sharing one local bus.
 */
export function startDualEventDaemon(opts: DualDaemonOptions): DualDaemonHandle {
  const larkBin = opts.larkBin ?? "lark-cli";
  const spawnFn = opts.spawnFn ?? defaultSpawnFn;
  const baseBackoffMs = opts.baseBackoffMs ?? 1000;
  const maxBackoffMs = opts.maxBackoffMs ?? 30_000;
  const shutdownGraceMs = opts.shutdownGraceMs ?? 5000;

  const messageConsumer = startSupervisedConsumer({
    eventKey: "im.message.receive_v1",
    larkBin,
    spawnFn,
    baseBackoffMs,
    maxBackoffMs,
    shutdownGraceMs,
    onError: opts.onError,
    onLine: async (raw) => {
      const msg = parseImMessageEvent(raw);
      if (msg.senderType === "bot") {
        return;
      }
      if (msg.messageId) {
        const claim = opts.store.claimEvent(
          `msg:${msg.messageId}`,
          "im.message.receive_v1",
        );
        if (claim.duplicate) return;
      }
      await opts.onMessage(msg);
    },
  });

  const cardConsumer = startSupervisedConsumer({
    eventKey: "card.action.trigger",
    larkBin,
    spawnFn,
    baseBackoffMs,
    maxBackoffMs,
    shutdownGraceMs,
    onError: opts.onError,
    onLine: async (raw) => {
      const action = parseCardActionEvent(raw);
      if (action.eventId) {
        const claim = opts.store.claimEvent(
          `card:${action.eventId}`,
          "card.action.trigger",
        );
        if (claim.duplicate) return;
      }
      await opts.onCardAction(action);
    },
  });

  const ready = Promise.all([messageConsumer.ready, cardConsumer.ready]).then(
    () => undefined,
  );

  const stop = async (): Promise<void> => {
    await Promise.all([messageConsumer.stop(), cardConsumer.stop()]);
  };

  return { ready, stop };
}
