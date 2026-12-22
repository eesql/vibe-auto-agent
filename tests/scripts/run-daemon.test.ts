import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EventStreamProcess } from "../../src/feishu/event-daemon.js";
import {
  assertDaemonAllowlist,
  bootstrapDaemon,
} from "../../scripts/run-daemon.js";
import { loadConfig } from "../../src/config/schema.js";

function createFakeProcess(): {
  proc: EventStreamProcess;
  stderr: PassThrough;
  killSignals: Array<NodeJS.Signals | number | undefined>;
} {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const killSignals: Array<NodeJS.Signals | number | undefined> = [];

  const proc: EventStreamProcess = {
    stdout,
    stderr,
    on: (event, listener) => {
      emitter.on(event, listener);
      return proc;
    },
    kill: (signal) => {
      killSignals.push(signal);
      if (signal === "SIGTERM") {
        setImmediate(() => emitter.emit("close", 0));
      }
      return true;
    },
  };

  return { proc, stderr, killSignals };
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("Daemon Bootstrap Entrypoint (scripts/run-daemon.ts)", () => {
  it("refuses to start when both ALLOWED_CHAT_IDS and ALLOWED_USER_IDS are empty", async () => {
    const cfg = loadConfig({ ERIC_OPEN_ID: "ou_eric" });
    expect(() => assertDaemonAllowlist(cfg)).toThrow(/empty allowlists/i);

    const spawnFn = vi.fn();
    await expect(
      bootstrapDaemon({
        env: { ERIC_OPEN_ID: "ou_eric" },
        spawnFn,
      }),
    ).rejects.toThrow(/empty allowlists/i);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("starts with allowlist, waits for [event] ready, and shuts down cleanly via SIGTERM", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-daemon-"));
    tempDirs.push(dir);
    const fake = createFakeProcess();
    const spawnFn = vi.fn().mockReturnValue(fake.proc);

    const running = await bootstrapDaemon({
      env: {
        ERIC_OPEN_ID: "ou_eric",
        VIBE_SQLITE_PATH: path.join(dir, "ledger.sqlite"),
        ALLOWED_CHAT_IDS: "oc_pilot_group",
        REVIEW_MODE: "isolated_subagent",
      },
      spawnFn,
    });

    fake.stderr.write("[event] ready\n");
    await running.handle.ready;

    await running.shutdown();
    // Idempotent second shutdown call
    await running.shutdown();

    expect(fake.killSignals).toEqual(["SIGTERM"]);
    expect(running.config.reviewMode).toBe("isolated_subagent");
    expect(fs.existsSync(path.join(dir, "ledger.sqlite"))).toBe(true);
  });
});
