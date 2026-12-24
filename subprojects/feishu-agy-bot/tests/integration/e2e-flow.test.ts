import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgySpawnProcess } from "../../src/agy/cli-runner.js";
import type { ChildStreamProcess } from "../../src/feishu/dual-daemon.js";
import type { CliExecFn } from "../../src/feishu/transport.js";
import type { SpecHandoffRecord } from "../../src/orchestrator/phase2-port.js";
import { bootstrapBot } from "../../scripts/run-bot.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakeStreamChild() {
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
    kill: (sig) => {
      signals.push(sig);
      if (sig === "SIGTERM") setImmediate(() => emitter.emit("close", 0));
      return true;
    },
  };
  return { proc, stdout, stderr, signals };
}

function makeFakeAgyChild(lines: string[]) {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc: AgySpawnProcess = {
    stdout,
    stderr,
    on: (event, listener) => {
      emitter.on(event, listener);
      return proc;
    },
    kill: () => true,
  };
  setImmediate(() => {
    for (const l of lines) stdout.write(l + "\n");
    stdout.end();
    stderr.end();
    emitter.emit("close", 0);
  });
  return proc;
}

describe("End-to-End Feishu-to-Antigravity Spec Flow", () => {
  it("runs group @Bot intake -> project selector -> multi-turn refinement -> RBAC confirm -> spec lock & Phase2 handoff -> SIGTERM shutdown", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-e2e-"));
    tempDirs.push(dir);
    const repoDir = path.join(dir, "target-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const projectsPath = path.join(dir, "projects.json");
    fs.writeFileSync(
      projectsPath,
      JSON.stringify({
        chatBindings: {},
        projects: {
          "target-app": {
            name: "Target App",
            executionTarget: "local",
            repoDir,
            specOutputDir: "docs/superpowers/specs",
          },
          "cloud-app": {
            name: "Cloud App",
            executionTarget: "remote",
            remoteProjectId: "cloud-1",
          },
        },
      }),
    );

    const daemonChildren: Array<ReturnType<typeof makeFakeStreamChild>> = [];
    const daemonSpawnFn = vi.fn(() => {
      const c = makeFakeStreamChild();
      daemonChildren.push(c);
      return c.proc;
    });

    let msgSeq = 0;
    const cardUpdates: string[] = [];
    const larkExecFn = vi.fn<CliExecFn>(async (_bin, args) => {
      if (args.includes("+messages-mget")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_biz_orig",
                  sender: { name: "PM" },
                  content: "希望在列表页增加按状态批量导出按钮",
                },
              ],
            },
          }),
          stderr: "",
        };
      }
      if (args.includes("/open-apis/interactive/v1/card/update")) {
        cardUpdates.push(args[args.indexOf("--data") + 1]);
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
      }
      msgSeq += 1;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: { message_id: `om_bot_${msgSeq}` },
        }),
        stderr: "",
      };
    });

    const agyArgsHistory: string[][] = [];
    let agyTurn = 0;
    const agySpawnFn = vi.fn((_cmd: string, args: string[]) => {
      agyArgsHistory.push(args);
      agyTurn += 1;
      if (agyTurn === 1) {
        return makeFakeAgyChild([
          JSON.stringify({ event: "init", conversation_id: "conv-e2e-77" }),
          JSON.stringify({
            event: "step_update",
            step_type: "tool_call",
            tool_call: { name: "grep_search" },
          }),
          JSON.stringify({
            event: "result",
            conversation_id: "conv-e2e-77",
            status: "SUCCESS",
            response:
              "初版评估完成。\n<spec_markdown>\n<!-- slug: batch-export -->\n# 批量导出 Spec v1\n## 1. 背景与目标\n支持按状态导出\n</spec_markdown>",
          }),
        ]);
      }
      return makeFakeAgyChild([
        JSON.stringify({
          event: "result",
          conversation_id: "conv-e2e-77",
          status: "SUCCESS",
          response:
            "已按你的要求增加 CSV/Excel 双格式。\n<spec_markdown>\n<!-- slug: batch-export -->\n# 批量导出 Spec v2\n## 1. 背景与目标\n支持按状态导出 CSV 与 Excel\n</spec_markdown>",
        }),
      ]);
    });

    const handoffs: SpecHandoffRecord[] = [];
    const running = await bootstrapBot({
      env: {
        FEISHU_AGY_SQLITE_PATH: path.join(dir, "bot.sqlite"),
        FEISHU_AGY_RUNS_DIR: path.join(dir, "runs"),
        PROJECTS_CONFIG_PATH: projectsPath,
        ALLOWED_CHAT_IDS: "oc_team_group",
        ALLOWED_USER_IDS: "ou_eric",
        BOT_OPEN_ID: "ou_bot",
      },
      daemonSpawnFn,
      larkExecFn,
      agySpawnFn,
      gitStatusFn: async () => [],
      phase2Port: {
        onSpecConfirmed: async (rec) => {
          handoffs.push(rec);
        },
      },
    });

    daemonChildren[0].stderr.write("[event] ready event_key=im.message.receive_v1\n");
    daemonChildren[1].stderr.write("[event] ready event_key=card.action.trigger\n");
    await running.daemon.ready;

    // 1. Group @Bot quoting business message -> triggers project selector card
    daemonChildren[0].stdout.write(
      JSON.stringify({
        type: "im.message.receive_v1",
        event_id: "ev_1",
        message_id: "om_root_e2e",
        chat_id: "oc_team_group",
        chat_type: "group",
        sender_id: "ou_colleague",
        sender_type: "user",
        message_type: "text",
        content: "@Bot 请评估这个需求",
        reply_to: "om_biz_orig",
        mentions: [{ id: "ou_bot", key: "@_user_1", name: "Bot" }],
      }) + "\n",
    );

    await new Promise((r) => setTimeout(r, 40));
    const sess = running.store.findSessionByRootMessage("om_root_e2e")!;
    expect(sess.status).toBe("WAITING_PROJECT");

    // 2. Select project -> runs Turn 1
    daemonChildren[1].stdout.write(
      JSON.stringify({
        type: "card.action.trigger",
        event_id: "ev_card_select",
        operator_id: "ou_colleague",
        chat_id: "oc_team_group",
        message_id: sess.activeCardMessageId!,
        token: "tok_sel",
        action_tag: "select_static",
        action_value: JSON.stringify({
          sessionId: sess.sessionId,
          action: "select_project",
        }),
        option: "target-app",
      }) + "\n",
    );

    await new Promise((r) => setTimeout(r, 60));
    await running.service.drain();
    expect(agyArgsHistory).toHaveLength(1);
    expect(agyArgsHistory[0][1]).toContain("希望在列表页增加按状态批量导出按钮");

    // 3. Thread side chatter ignored + real follow-up continues --conversation conv-e2e-77
    daemonChildren[0].stdout.write(
      JSON.stringify({
        type: "im.message.receive_v1",
        event_id: "ev_2",
        message_id: "om_side",
        chat_id: "oc_team_group",
        chat_type: "group",
        sender_id: "ou_colleague",
        sender_type: "user",
        message_type: "text",
        content: "// 等等我找产品确认下",
        root_id: "om_root_e2e",
      }) + "\n",
    );
    daemonChildren[0].stdout.write(
      JSON.stringify({
        type: "im.message.receive_v1",
        event_id: "ev_3",
        message_id: "om_followup",
        chat_id: "oc_team_group",
        chat_type: "group",
        sender_id: "ou_eric",
        sender_type: "user",
        message_type: "text",
        content: "需要同时支持 CSV 和 Excel",
        root_id: "om_root_e2e",
      }) + "\n",
    );

    await new Promise((r) => setTimeout(r, 60));
    await running.service.drain();
    expect(agyArgsHistory).toHaveLength(2);
    expect(agyArgsHistory[1]).toContain("--conversation");
    expect(agyArgsHistory[1]).toContain("conv-e2e-77");

    // 4. Unauthorized user cannot lock Spec; authorized user locks Spec to disk
    daemonChildren[1].stdout.write(
      JSON.stringify({
        type: "card.action.trigger",
        event_id: "ev_lock_deny",
        operator_id: "ou_colleague",
        chat_id: "oc_team_group",
        message_id: running.store.getSession(sess.sessionId)!.activeCardMessageId!,
        token: "tok_deny",
        action_tag: "button",
        action_value: JSON.stringify({
          sessionId: sess.sessionId,
          action: "confirm_spec",
        }),
      }) + "\n",
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(handoffs).toHaveLength(0);

    daemonChildren[1].stdout.write(
      JSON.stringify({
        type: "card.action.trigger",
        event_id: "ev_lock_ok",
        operator_id: "ou_eric",
        chat_id: "oc_team_group",
        message_id: running.store.getSession(sess.sessionId)!.activeCardMessageId!,
        token: "tok_lock",
        action_tag: "button",
        action_value: JSON.stringify({
          sessionId: sess.sessionId,
          action: "confirm_spec",
        }),
      }) + "\n",
    );

    await new Promise((r) => setTimeout(r, 60));
    await running.service.drain();
    expect(handoffs).toHaveLength(1);
    expect(fs.readFileSync(handoffs[0].specPath, "utf8")).toContain("批量导出 Spec v2");
    expect(cardUpdates).toHaveLength(1);
    expect(cardUpdates[0]).toContain("agy -r conv-e2e-77");

    await running.shutdown();
    expect(daemonChildren[0].signals).toEqual(["SIGTERM"]);
    expect(daemonChildren[1].signals).toEqual(["SIGTERM"]);
  });
});
