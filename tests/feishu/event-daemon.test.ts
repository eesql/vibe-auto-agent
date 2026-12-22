import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openLedgerDb } from "../../src/ledger/db.js";
import { editBotMessage } from "../../src/feishu/bot-transport.js";
import {
  claimProcessedEvent,
  startEventDaemon,
  type EventStreamProcess,
} from "../../src/feishu/event-daemon.js";

function createFakeProcess(): {
  proc: EventStreamProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  killSignals: Array<NodeJS.Signals | number | undefined>;
  emitExit: (code: number | null) => void;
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

  return {
    proc,
    stdout,
    stderr,
    killSignals,
    emitExit: (code) => emitter.emit("close", code),
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("Persistent Event Daemon & Dedup", () => {
  it("deduplicates event_id across database reopens", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-dedup-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "ledger.sqlite");

    const db1 = openLedgerDb(dbPath);
    expect(claimProcessedEvent(db1, "ev_1001", "im.message.receive_v1", 1000)).toEqual({
      duplicate: false,
    });
    expect(claimProcessedEvent(db1, "ev_1001", "im.message.receive_v1", 1001)).toEqual({
      duplicate: true,
    });
    db1.close();

    const db2 = openLedgerDb(dbPath);
    expect(claimProcessedEvent(db2, "ev_1001", "im.message.receive_v1", 1002)).toEqual({
      duplicate: true,
    });
    expect(claimProcessedEvent(db2, "ev_1002", "card.action.trigger", 1003)).toEqual({
      duplicate: false,
    });
    db2.close();
  });

  it("waits for [event] ready, filters allowlists, deduplicates NDJSON events, and stops with SIGTERM", async () => {
    const db = openLedgerDb(":memory:");
    const fake = createFakeProcess();
    const spawnFn = vi.fn().mockReturnValue(fake.proc);
    const onUserMessage = vi.fn().mockResolvedValue(undefined);
    const onCardAction = vi.fn().mockResolvedValue(undefined);

    const handle = startEventDaemon({
      db,
      eventKey: "im.message.receive_v1",
      allowedChatIds: ["oc_allowed"],
      allowedUserIds: ["ou_eric"],
      onUserMessage,
      onCardAction,
      spawnFn,
    });

    let readyResolved = false;
    handle.ready.then(() => {
      readyResolved = true;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(readyResolved).toBe(false);

    fake.stderr.write("[event] ready\n");
    await handle.ready;
    expect(readyResolved).toBe(true);

    // Non-allowlisted chat message must be ignored
    fake.stdout.write(
      JSON.stringify({
        header: { event_id: "ev_blocked_chat", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_eric" } },
          message: {
            chat_id: "oc_stranger",
            message_id: "om_1",
            message_type: "text",
            content: JSON.stringify({ text: "hello" }),
          },
        },
      }) + "\n",
    );

    // Allowed message delivered twice must fire handler only once
    const allowedLine =
      JSON.stringify({
        header: { event_id: "ev_ok_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_eric" } },
          message: {
            chat_id: "oc_allowed",
            message_id: "om_2",
            message_type: "text",
            content: JSON.stringify({ text: "新增状态筛选" }),
          },
        },
      }) + "\n";

    fake.stdout.write(allowedLine);
    fake.stdout.write(allowedLine);

    await new Promise((r) => setTimeout(r, 30));
    expect(onUserMessage).toHaveBeenCalledTimes(1);
    expect(onUserMessage.mock.calls[0][0].text).toBe("新增状态筛选");
    expect(onCardAction).not.toHaveBeenCalled();

    await handle.stop();
    expect(fake.killSignals).toEqual(["SIGTERM"]);
    db.close();
  });

  it("edits an existing bot message via im +messages-edit --as bot", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, data: { message_id: "om_progress_1" } }),
      stderr: "",
    });

    await editBotMessage("om_progress_1", "进度：已完成本地 E2E 测试", { execFn });

    expect(execFn).toHaveBeenCalledTimes(1);
    const args = execFn.mock.calls[0][1];
    expect(args).toEqual([
      "im",
      "+messages-edit",
      "--message-id",
      "om_progress_1",
      "--text",
      "进度：已完成本地 E2E 测试",
      "--as",
      "bot",
      "--json",
    ]);
  });
});
