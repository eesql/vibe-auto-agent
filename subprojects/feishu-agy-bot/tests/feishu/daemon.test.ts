import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { BotStore } from "../../src/db.js";
import {
  parseCardActionEvent,
  parseImMessageEvent,
} from "../../src/feishu/event-parser.js";
import {
  startDualEventDaemon,
  type ChildStreamProcess,
} from "../../src/feishu/dual-daemon.js";

function makeFakeChild() {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const signals: Array<NodeJS.Signals | number | undefined> = [];

  const proc: ChildStreamProcess = {
    stdin,
    stdout,
    stderr,
    on: (event, listener) => {
      emitter.on(event, listener);
      return proc;
    },
    kill: (signal) => {
      signals.push(signal);
      if (signal === "SIGTERM") {
        setImmediate(() => emitter.emit("close", 0));
      }
      return true;
    },
  };

  return {
    proc,
    stdin,
    stdout,
    stderr,
    signals,
    emitClose: (code: number | null) => emitter.emit("close", code),
  };
}

describe("Feishu Flat Event Parser & Dual Daemon", () => {
  it("parses lark-cli v1.0.100 flat im.message.receive_v1 payload", () => {
    const msg = parseImMessageEvent({
      type: "im.message.receive_v1",
      event_id: "ev_100",
      message_id: "om_msg_1",
      chat_id: "oc_group_1",
      chat_type: "group",
      sender_id: "ou_eric",
      sender_type: "user",
      message_type: "text",
      content: "@Bot 请帮我评估这个需求",
      root_id: "om_root_0",
      reply_to: "om_parent_0",
      thread_id: "omt_1",
      mentions: [{ id: "ou_bot", key: "@_user_1", name: "Bot" }],
    });
    expect(msg.messageId).toBe("om_msg_1");
    expect(msg.senderId).toBe("ou_eric");
    expect(msg.senderType).toBe("user");
    expect(msg.chatType).toBe("group");
    expect(msg.content).toBe("@Bot 请帮我评估这个需求");
    expect(msg.rootId).toBe("om_root_0");
    expect(msg.replyTo).toBe("om_parent_0");
    expect(msg.mentions).toHaveLength(1);
  });

  it("fails closed on unknown chat_type and treats sender_type='app' as bot", () => {
    const unknownChat = parseImMessageEvent({
      message_id: "om_unk",
      chat_id: "oc_x",
      sender_id: "ou_1",
      sender_type: "app",
      content: "hi",
    });
    expect(unknownChat.chatType).toBe("group");
    expect(unknownChat.senderType).toBe("bot");
  });

  it("parses lark-cli v1.0.100 flat card.action.trigger payload", () => {
    const action = parseCardActionEvent({
      type: "card.action.trigger",
      event_id: "ev_card_1",
      operator_id: "ou_eric",
      chat_id: "oc_group_1",
      message_id: "om_card_1",
      token: "tok_abc",
      action_tag: "select_static",
      action_name: "project_select",
      action_value: JSON.stringify({ sessionId: "sess_1", action: "select_project" }),
      option: "vibe-auto-agent",
      form_value: JSON.stringify({ note: "fast" }),
    });
    expect(action.eventId).toBe("ev_card_1");
    expect(action.operatorId).toBe("ou_eric");
    expect(action.token).toBe("tok_abc");
    expect(action.actionValue).toEqual({ sessionId: "sess_1", action: "select_project" });
    expect(action.option).toBe("vibe-auto-agent");
    expect(action.formValue).toEqual({ note: "fast" });
  });

  it("spawns both consumers with open stdin, deduplicates by message_id across event_ids, drops bot messages, and restarts on crash", async () => {
    const store = new BotStore(":memory:");
    const spawned: Array<{ args: string[]; child: ReturnType<typeof makeFakeChild> }> = [];
    const spawnFn = vi.fn((_cmd: string, args: string[]) => {
      const child = makeFakeChild();
      spawned.push({ args, child });
      return child.proc;
    });

    const onMessage = vi.fn().mockResolvedValue(undefined);
    const onCardAction = vi.fn().mockResolvedValue(undefined);

    const handle = startDualEventDaemon({
      store,
      onMessage,
      onCardAction,
      spawnFn,
      baseBackoffMs: 15,
      maxBackoffMs: 30,
    });

    expect(spawned).toHaveLength(2);
    expect(spawned[0].args).toContain("im.message.receive_v1");
    expect(spawned[1].args).toContain("card.action.trigger");
    // stdin must remain open (not ended) to avoid lark-cli unbounded stdin-EOF exit
    expect(spawned[0].child.stdin.writableEnded).toBe(false);
    expect(spawned[1].child.stdin.writableEnded).toBe(false);

    let isReady = false;
    handle.ready.then(() => {
      isReady = true;
    });

    spawned[0].child.stderr.write("[event] ready event_key=im.message.receive_v1\n");
    await new Promise((r) => setTimeout(r, 10));
    expect(isReady).toBe(false);

    spawned[1].child.stderr.write("[event] ready event_key=card.action.trigger\n");
    await handle.ready;
    expect(isReady).toBe(true);

    // Review Focus #1: same message_id delivered twice under different event_ids
    spawned[0].child.stdout.write(
      JSON.stringify({
        type: "im.message.receive_v1",
        event_id: "ev_1",
        message_id: "om_dup_1",
        chat_id: "oc_1",
        chat_type: "p2p",
        sender_id: "ou_eric",
        sender_type: "user",
        message_type: "text",
        content: "hello",
      }) + "\n",
    );
    spawned[0].child.stdout.write(
      JSON.stringify({
        type: "im.message.receive_v1",
        event_id: "ev_2",
        message_id: "om_dup_1",
        chat_id: "oc_1",
        chat_type: "p2p",
        sender_id: "ou_eric",
        sender_type: "user",
        message_type: "text",
        content: "hello",
      }) + "\n",
    );
    // Bot self message must be dropped
    spawned[0].child.stdout.write(
      JSON.stringify({
        type: "im.message.receive_v1",
        event_id: "ev_bot",
        message_id: "om_bot_1",
        chat_id: "oc_1",
        chat_type: "p2p",
        sender_id: "ou_bot",
        sender_type: "bot",
        message_type: "text",
        content: "echo",
      }) + "\n",
    );

    // Card action dedup on event_id
    const cardLine =
      JSON.stringify({
        type: "card.action.trigger",
        event_id: "ev_card_dup",
        operator_id: "ou_eric",
        chat_id: "oc_1",
        message_id: "om_c1",
        token: "tok_1",
        action_tag: "button",
        action_value: JSON.stringify({ sessionId: "s1", action: "confirm_spec" }),
      }) + "\n";
    spawned[1].child.stdout.write(cardLine);
    spawned[1].child.stdout.write(cardLine);

    await new Promise((r) => setTimeout(r, 30));
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage.mock.calls[0][0].messageId).toBe("om_dup_1");
    expect(onCardAction).toHaveBeenCalledTimes(1);

    // Simulate unexpected crash of message consumer -> auto-restarts
    spawned[0].child.emitClose(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(spawned).toHaveLength(3);
    expect(spawned[2].args).toContain("im.message.receive_v1");

    await handle.stop();
    expect(spawned[1].child.signals).toEqual(["SIGTERM"]);
    expect(spawned[2].child.signals).toEqual(["SIGTERM"]);
    store.close();
  });
});
