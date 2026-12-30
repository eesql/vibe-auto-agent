import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgyCliRunner, AgyTurnRequest, AgyTurnResult } from "../../src/agy/cli-runner.js";
import type { BotConfig, ProjectsRegistry } from "../../src/config.js";
import { BotStore } from "../../src/db.js";
import type { ParsedCardAction, ParsedImMessage } from "../../src/feishu/event-parser.js";
import type { FeishuTransport } from "../../src/feishu/transport.js";
import type { Phase2ExecutorPort, SpecHandoffRecord } from "../../src/orchestrator/phase2-port.js";
import { SessionService } from "../../src/orchestrator/session-service.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(opts: {
  registry?: ProjectsRegistry;
  configOverrides?: Partial<BotConfig>;
  agyRunTurn?: (req: AgyTurnRequest) => Promise<AgyTurnResult>;
} = {}) {
  const rootDir = makeTempDir("feishu-sess-");
  const repoDir = path.join(rootDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const runsDir = path.join(rootDir, "runs");

  const registry: ProjectsRegistry = opts.registry ?? {
    defaultProject: "local-app",
    chatBindings: {},
    projects: {
      "local-app": {
        slug: "local-app",
        name: "Local App",
        executionTarget: "local",
        repoDir,
        specOutputDir: "docs/superpowers/specs",
      },
      "cloud-app": {
        slug: "cloud-app",
        name: "Cloud App",
        executionTarget: "remote",
        remoteProjectId: "remote-1",
        specOutputDir: "docs/superpowers/specs",
      },
    },
  };

  const config: BotConfig = {
    sqlitePath: ":memory:",
    runsDir,
    projectsConfigPath: "projects.json",
    allowedChatIds: ["oc_allowed_group"],
    allowedUserIds: ["ou_eric"],
    groupRequireUserAllowlist: false,
    botOpenId: "ou_bot",
    agyBin: "agy",
    larkBin: "lark-cli",
    agyTurnTimeoutSec: 60,
    maxConcurrentAgyTurns: 2,
    maxAutoFixRetries: 2,
    progressEditIntervalMs: 10,
    ...opts.configOverrides,
  };

  const store = new BotStore(":memory:");
  let msgSeq = 0;
  const sentTexts: Array<{ messageId: string; text: string }> = [];
  const editedTexts: Array<{ messageId: string; text: string }> = [];
  const sentCards: Array<{ messageId: string; card: unknown }> = [];
  const updatedCards: Array<{ token: string; card: unknown }> = [];

  const transport = {
    replyTextInThread: vi.fn(async (messageId: string, text: string) => {
      sentTexts.push({ messageId, text });
      msgSeq += 1;
      return { messageId: `om_bot_txt_${msgSeq}` };
    }),
    replyCardInThread: vi.fn(async (messageId: string, card: unknown) => {
      sentCards.push({ messageId, card });
      msgSeq += 1;
      return { messageId: `om_bot_card_${msgSeq}` };
    }),
    editMessageText: vi.fn(async (messageId: string, text: string) => {
      editedTexts.push({ messageId, text });
    }),
    updateCardByToken: vi.fn(async (token: string, card: unknown) => {
      updatedCards.push({ token, card });
    }),
    fetchMessagesMget: vi.fn(async () => []),
    fetchRawMessage: vi.fn(async () => ({})),
    downloadResource: vi.fn(async () => ({ sizeBytes: 10 })),
    runLark: vi.fn(async () => ({})),
  } as unknown as FeishuTransport;

  const agyCalls: AgyTurnRequest[] = [];
  const agyRunner = {
    runTurn: vi.fn(async (req: AgyTurnRequest) => {
      agyCalls.push(req);
      if (opts.agyRunTurn) {
        return opts.agyRunTurn(req);
      }
      req.onConversationId?.("conv-001");
      return {
        ok: true,
        conversationId: "conv-001",
        response:
          "可行性高\n<spec_markdown>\n<!-- slug: demo-feature -->\n# Demo Spec\n## 1. 背景与目标\n目标\n</spec_markdown>",
        durationMs: 20,
        unexpectedDirtyFiles: [],
      };
    }),
  } as unknown as AgyCliRunner;

  const handoffs: SpecHandoffRecord[] = [];
  const phase2Port: Phase2ExecutorPort = {
    onSpecConfirmed: vi.fn(async (rec) => {
      handoffs.push(rec);
    }),
  };

  const service = new SessionService({
    config,
    registry,
    store,
    transport,
    agyRunner,
    phase2Port,
  });

  return {
    rootDir,
    repoDir,
    runsDir,
    store,
    service,
    sentTexts,
    editedTexts,
    sentCards,
    updatedCards,
    agyCalls,
    handoffs,
  };
}

function makeMsg(overrides: Partial<ParsedImMessage>): ParsedImMessage {
  return {
    messageId: "om_1",
    eventId: "ev_1",
    chatId: "oc_p2p_eric",
    chatType: "p2p",
    senderId: "ou_eric",
    senderType: "user",
    messageType: "text",
    content: "新增暗黑模式",
    mentions: [],
    raw: {},
    ...overrides,
  };
}

describe("SessionService Orchestrator", () => {
  it("enforces tiered allowlist for P2P, group chats, and confirm_spec card lock", async () => {
    const h = createHarness();

    // 1. P2P from allowed user succeeds even though oc_p2p_eric is not in ALLOWED_CHAT_IDS
    await h.service.handleMessage(makeMsg({ messageId: "om_p2p_1" }));
    await h.service.drain();
    expect(h.agyCalls).toHaveLength(1);
    const sess = h.store.findSessionByRootMessage("om_p2p_1")!;
    expect(sess.status).toBe("WAITING_FEEDBACK");

    // 2. P2P from unlisted user is ignored
    await h.service.handleMessage(
      makeMsg({ messageId: "om_p2p_stranger", senderId: "ou_stranger" }),
    );
    await h.service.drain();
    expect(h.agyCalls).toHaveLength(1);

    // 3. Group message in unlisted group from allowed user is ignored
    await h.service.handleMessage(
      makeMsg({
        messageId: "om_ext_grp",
        chatId: "oc_external_group",
        chatType: "group",
        senderId: "ou_eric",
        mentions: [{ id: "ou_bot", key: "@_user_1", name: "Bot" }],
      }),
    );
    await h.service.drain();
    expect(h.agyCalls).toHaveLength(1);

    // 4. Allowed group without @Bot or /spec is ignored
    await h.service.handleMessage(
      makeMsg({
        messageId: "om_grp_noise",
        chatId: "oc_allowed_group",
        chatType: "group",
        senderId: "ou_colleague",
        content: "今天中午吃什么",
      }),
    );
    await h.service.drain();
    expect(h.agyCalls).toHaveLength(1);

    // 5. Unauthorized user clicking confirm_spec is blocked (writes no file)
    const unauthAction: ParsedCardAction = {
      eventId: "ev_c1",
      operatorId: "ou_colleague",
      chatId: "oc_p2p_eric",
      messageId: sess.activeCardMessageId!,
      token: "tok_unauth",
      actionTag: "button",
      actionValue: { sessionId: sess.sessionId, action: "confirm_spec" },
      raw: {},
    };
    await h.service.handleCardAction(unauthAction);
    expect(h.handoffs).toHaveLength(0);

    // 6. Authorized user clicking confirm_spec writes spec file & emits Phase2 handoff
    await h.service.handleCardAction({
      ...unauthAction,
      eventId: "ev_c2",
      operatorId: "ou_eric",
      token: "tok_ok",
    });
    expect(h.handoffs).toHaveLength(1);
    expect(fs.existsSync(h.handoffs[0].specPath)).toBe(true);
    expect(fs.existsSync(h.handoffs[0].archiveSpecPath)).toBe(true);
    expect(h.handoffs[0].specPath).toContain("demo-feature");
    expect(h.updatedCards).toHaveLength(1);
    expect(h.store.getSession(sess.sessionId)?.status).toBe("SPEC_CONFIRMED");

    h.store.close();
  });

  it("prompts project selector card when target project is ambiguous, then starts Turn 1 on select", async () => {
    const h = createHarness({
      registry: {
        chatBindings: {},
        projects: {
          "app-a": {
            slug: "app-a",
            name: "App A",
            executionTarget: "local",
            repoDir: makeTempDir("repo-a-"),
            specOutputDir: "docs/superpowers/specs",
          },
          "app-b": {
            slug: "app-b",
            name: "App B",
            executionTarget: "remote",
            remoteProjectId: "rem-b",
            specOutputDir: "docs/superpowers/specs",
          },
        },
      },
    });

    await h.service.handleMessage(makeMsg({ messageId: "om_amb_1", content: "加个导出" }));
    await h.service.drain();
    expect(h.agyCalls).toHaveLength(0);
    const sess = h.store.findSessionByRootMessage("om_amb_1")!;
    expect(sess.status).toBe("WAITING_PROJECT");
    expect(JSON.stringify(h.sentCards[0].card)).toContain("select_static");

    await h.service.handleCardAction({
      eventId: "ev_sel_1",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: sess.activeCardMessageId!,
      token: "tok_sel",
      actionTag: "select_static",
      actionValue: { sessionId: sess.sessionId, action: "select_project" },
      option: "app-b",
      raw: {},
    });
    await h.service.drain();
    expect(h.agyCalls).toHaveLength(1);
    expect(h.agyCalls[0].project.slug).toBe("app-b");
    h.store.close();
  });

  it("serializes rapid-fire thread follow-ups so Turn 2 receives Turn 1 conversationId, ignores // comments, and preserves cached spec on Q&A turns (Review Focus #3 & #4)", async () => {
    let releaseTurn1!: () => void;
    let callCount = 0;
    const h = createHarness({
      agyRunTurn: async (req) => {
        callCount += 1;
        if (callCount === 1) {
          req.onConversationId?.("conv-serial-99");
          await new Promise<void>((r) => {
            releaseTurn1 = r;
          });
          return {
            ok: true,
            conversationId: "conv-serial-99",
            response: "初版评估\n<spec_markdown>\n# Cached Spec V1\n</spec_markdown>",
            durationMs: 30,
            unexpectedDirtyFiles: [],
          };
        }
        return {
          ok: true,
          conversationId: req.conversationId,
          response: "纯答疑：支持全量导出，无需改动原 Spec 结构。",
          durationMs: 10,
          unexpectedDirtyFiles: [],
        };
      },
    });

    const p1 = h.service.handleMessage(
      makeMsg({ messageId: "om_ser_1", content: "#cloud-app 需要导出功能" }),
    );
    await new Promise((r) => setTimeout(r, 15));

    // Fire follow-up while Turn 1 is still in flight + a // side comment
    const p2 = h.service.handleMessage(
      makeMsg({
        messageId: "om_ser_comment",
        rootId: "om_ser_1",
        content: "// 这条是同事旁白",
      }),
    );
    const p3 = h.service.handleMessage(
      makeMsg({
        messageId: "om_ser_2",
        rootId: "om_ser_1",
        content: "请问导出支持全量吗？",
      }),
    );

    releaseTurn1();
    await Promise.all([p1, p2, p3]);
    await h.service.drain();

    expect(h.agyCalls).toHaveLength(2);
    expect(h.agyCalls[0].project.slug).toBe("cloud-app");
    expect(h.agyCalls[1].conversationId).toBe("conv-serial-99");
    // Cached Spec V1 preserved because Turn 2 was Q&A-only
    expect(h.store.findSessionByRootMessage("om_ser_1")?.latestSpecMarkdown).toContain(
      "# Cached Spec V1",
    );
    h.store.close();
  });

  it("reports agy auth/runtime failure in-thread without crashing (Review Focus #5)", async () => {
    const h = createHarness({
      agyRunTurn: async () => ({
        ok: false,
        response: "",
        durationMs: 5,
        unexpectedDirtyFiles: [],
        error: "Not authenticated: run agy login first",
      }),
    });

    await h.service.handleMessage(makeMsg({ messageId: "om_fail_1" }));
    await h.service.drain();

    expect(h.store.findSessionByRootMessage("om_fail_1")?.status).toBe("FAILED");
    expect(h.editedTexts.some((e) => e.text.includes("Not authenticated"))).toBe(true);
    h.store.close();
  });

  it("allows concurrent cross-session turns without head-of-line blocking, guards duplicate confirm_spec, preserves Phase2 handoff on card update failure, and replays initial prompt on Turn 1 retry", async () => {
    let releaseA!: () => void;
    let turnBCalledWhileABlocked = false;
    let aFinished = false;
    const h = createHarness({
      agyRunTurn: async (req) => {
        if (req.prompt.includes("需求A")) {
          req.onConversationId?.("conv-A");
          await new Promise<void>((r) => {
            releaseA = r;
          });
          aFinished = true;
          return {
            ok: true,
            conversationId: "conv-A",
            response: "A完成\n<spec_markdown>\n# Spec A\n</spec_markdown>",
            durationMs: 10,
            unexpectedDirtyFiles: [],
          };
        }
        if (req.prompt.includes("需求B")) {
          turnBCalledWhileABlocked = !aFinished;
          return {
            ok: true,
            conversationId: "conv-B",
            response: "B完成\n<spec_markdown>\n# Spec B\n</spec_markdown>",
            durationMs: 10,
            unexpectedDirtyFiles: [],
          };
        }
        if (req.prompt.includes("重试测试") && !req.prompt.includes("再试一次")) {
          return {
            ok: false,
            response: "",
            durationMs: 5,
            unexpectedDirtyFiles: [],
            error: "temp auth fail",
          };
        }
        return {
          ok: true,
          conversationId: "conv-retry",
          response: "重试成功\n<spec_markdown>\n# Spec Retry\n</spec_markdown>",
          durationMs: 10,
          unexpectedDirtyFiles: [],
        };
      },
    });

    // Cross-session concurrency: handleMessage returns without waiting for agy Turn A
    await h.service.handleMessage(makeMsg({ messageId: "om_A", content: "需求A" }));
    await h.service.handleMessage(makeMsg({ messageId: "om_B", content: "需求B" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(turnBCalledWhileABlocked).toBe(true);
    releaseA();
    await h.service.drain();

    // Turn 1 failure retry must use buildInitialSpecPrompt (contains <spec_markdown> instruction)
    await h.service.handleMessage(makeMsg({ messageId: "om_retry_root", content: "重试测试" }));
    await h.service.drain();
    await h.service.handleMessage(
      makeMsg({ messageId: "om_retry_2", rootId: "om_retry_root", content: "再试一次" }),
    );
    await h.service.drain();
    const retryCall = h.agyCalls[h.agyCalls.length - 1];
    expect(retryCall.prompt).toContain("<spec_markdown>");

    // Card update failure must NOT skip Phase 2 handoff; second confirm_spec must be ignored
    const sessB = h.store.findSessionByRootMessage("om_B")!;
    (h.service as unknown as { transport: { updateCardByToken: ReturnType<typeof vi.fn> } }).transport.updateCardByToken.mockRejectedValueOnce(
      new Error("card token expired"),
    );
    const confirmAction: ParsedCardAction = {
      eventId: "ev_cf_1",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: sessB.activeCardMessageId!,
      token: "tok_exp",
      actionTag: "button",
      actionValue: { sessionId: sessB.sessionId, action: "confirm_spec" },
      raw: {},
    };
    await h.service.handleCardAction(confirmAction);
    await h.service.handleCardAction({ ...confirmAction, eventId: "ev_cf_2" });
    expect(h.handoffs).toHaveLength(1);
    h.store.close();
  });

  it("generates, refines in-thread, and locks a development Plan after Spec confirmation", async () => {
    let callIdx = 0;
    const planHandoffs: unknown[] = [];
    const h = createHarness({
      agyRunTurn: async (req) => {
        callIdx += 1;
        if (callIdx === 1) {
          req.onConversationId?.("conv-plan-flow");
          return {
            ok: true,
            conversationId: "conv-plan-flow",
            response: "Spec 初稿\n<spec_markdown>\n<!-- slug: 发酵时序行编辑 -->\n# 发酵时序行编辑 Spec\n</spec_markdown>",
            durationMs: 10,
            unexpectedDirtyFiles: [],
          };
        }
        if (callIdx === 2) {
          return {
            ok: true,
            conversationId: req.conversationId,
            response: "计划初稿\n<plan_markdown>\n# Row Edit Plan v1\n### Task 1\n</plan_markdown>",
            durationMs: 12,
            unexpectedDirtyFiles: [],
          };
        }
        return {
          ok: true,
          conversationId: req.conversationId,
          response: "已细化测试步骤\n<plan_markdown>\n# Row Edit Plan v2\n### Task 1\n### Task 2\n</plan_markdown>",
          durationMs: 11,
          unexpectedDirtyFiles: [],
        };
      },
    });
    (h.service as unknown as { phase2Port: { onPlanConfirmed?: (r: unknown) => Promise<void> } }).phase2Port.onPlanConfirmed = async (r) => {
      planHandoffs.push(r);
    };

    // 1. Draft & confirm Spec
    await h.service.handleMessage(makeMsg({ messageId: "om_pf_1", content: "支持时序行编辑" }));
    await h.service.drain();
    const sess = h.store.findSessionByRootMessage("om_pf_1")!;
    await h.service.handleCardAction({
      eventId: "ev_lock_spec",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: sess.activeCardMessageId!,
      token: "tok_spec",
      actionTag: "button",
      actionValue: { sessionId: sess.sessionId, action: "confirm_spec" },
      raw: {},
    });
    expect(h.store.getSession(sess.sessionId)?.status).toBe("SPEC_CONFIRMED");
    expect(JSON.stringify(h.updatedCards[0].card)).toContain("generate_plan");

    // 2. Click generate_plan -> runs Turn 2 reusing conv-plan-flow
    await h.service.handleCardAction({
      eventId: "ev_gen_plan",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: sess.activeCardMessageId!,
      token: "tok_plan_gen",
      actionTag: "button",
      actionValue: { sessionId: sess.sessionId, action: "generate_plan" },
      raw: {},
    });
    await h.service.drain();
    expect(h.agyCalls).toHaveLength(2);
    expect(h.agyCalls[1].conversationId).toBe("conv-plan-flow");
    expect(h.store.getSession(sess.sessionId)?.status).toBe("PLAN_WAITING_FEEDBACK");

    // 3. Refine Plan in-thread -> runs Turn 3
    await h.service.handleMessage(
      makeMsg({
        messageId: "om_pf_2",
        rootId: "om_pf_1",
        content: "补充前端单测任务",
      }),
    );
    await h.service.drain();
    expect(h.agyCalls).toHaveLength(3);
    expect(h.store.getSession(sess.sessionId)?.latestPlanMarkdown).toContain("Row Edit Plan v2");

    // 4. Lock Plan -> writes docs/superpowers/plans/...-plan.md & emits onPlanConfirmed
    await h.service.handleCardAction({
      eventId: "ev_lock_plan",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: h.store.getSession(sess.sessionId)!.activeCardMessageId!,
      token: "tok_lock_plan",
      actionTag: "button",
      actionValue: { sessionId: sess.sessionId, action: "confirm_plan" },
      raw: {},
    });
    const finalSess = h.store.getSession(sess.sessionId)!;
    expect(finalSess.status).toBe("PLAN_CONFIRMED");
    expect(finalSess.confirmedSpecPath).toContain("发酵时序行编辑");
    expect(finalSess.confirmedPlanPath).toBeTruthy();
    expect(finalSess.confirmedPlanPath).toContain("发酵时序行编辑");
    expect(fs.existsSync(finalSess.confirmedPlanPath!)).toBe(true);
    expect(fs.readFileSync(finalSess.confirmedPlanPath!, "utf8")).toContain("Row Edit Plan v2");
    expect(planHandoffs).toHaveLength(1);
    h.store.close();
  });

  it("runs Phase 2 isolated worktree dev -> auto-fix retry -> fresh-context read-only review -> gated PR creation", async () => {
    let agyStep = 0;
    const h = createHarness({
      agyRunTurn: async (req) => {
        agyStep += 1;
        if (agyStep === 1) {
          req.onConversationId?.("conv-p2");
          return {
            ok: true,
            conversationId: "conv-p2",
            response: "Spec\n<spec_markdown>\n<!-- slug: timepoint-edit -->\n# 时序行编辑\n</spec_markdown>",
            durationMs: 10,
            unexpectedDirtyFiles: [],
          };
        }
        if (agyStep === 2) {
          return {
            ok: true,
            conversationId: req.conversationId,
            response: "Plan\n<plan_markdown>\n# 时序行编辑计划\n### Task 1\n</plan_markdown>",
            durationMs: 10,
            unexpectedDirtyFiles: [],
          };
        }
        if (agyStep === 3 || agyStep === 4) {
          return {
            ok: true,
            conversationId: req.conversationId,
            response: agyStep === 3 ? "实现完成" : "已修复单测错误",
            durationMs: 15,
            unexpectedDirtyFiles: [],
          };
        }
        // Step 5: fresh-context independent review
        return {
          ok: true,
          conversationId: "conv-review-fresh",
          response:
            '<review_json>{"approved":true,"summary":"实现干净，单测覆盖完整","findings":[]}</review_json>',
          durationMs: 8,
          unexpectedDirtyFiles: [],
        };
      },
    });

    const createWorktree = vi.fn(async (opts: { worktreePath: string; branchName: string }) => ({
      worktreePath: opts.worktreePath,
      branchName: opts.branchName,
    }));
    let verifyAttempt = 0;
    const runVerify = vi.fn(async () => {
      verifyAttempt += 1;
      if (verifyAttempt === 1) {
        return {
          passed: false,
          results: [{ command: "npm test", exitCode: 1, outputTail: "AssertionError", durationMs: 5 }],
        };
      }
      return {
        passed: true,
        results: [{ command: "npm test", exitCode: 0, outputTail: "all passed", durationMs: 5 }],
      };
    });
    const inspectChanges = vi.fn(async () => ({
      changedFiles: ["src/timepoints.ts", "tests/timepoints.test.ts"],
      diffStat: "2 files changed",
    }));
    const publishPr = vi.fn(async () => ({
      commitSha: "deadbeef1234",
      prUrl: "https://github.com/org/bio-workbench/pull/88",
    }));
    const cleanupWt = vi.fn(async () => undefined);

    // Attach injectable Phase 2 worktree ops + verifyCommands
    const project = (h.service as unknown as { registry: ProjectsRegistry }).registry.projects["local-app"];
    project.verifyCommands = ["npm test"];
    project.baseBranch = "main";
    (h.service as unknown as { worktreeOps: unknown }).worktreeOps = {
      createIsolatedWorktree: createWorktree,
      runVerifyCommands: runVerify,
      inspectWorktreeChanges: inspectChanges,
      commitPushAndCreatePr: publishPr,
      cleanupWorktree: cleanupWt,
    };

    // 1. Spec -> lock -> Plan -> lock
    await h.service.handleMessage(makeMsg({ messageId: "om_p2_1", content: "支持时序行编辑" }));
    await h.service.drain();
    const sess = h.store.findSessionByRootMessage("om_p2_1")!;
    await h.service.handleCardAction({
      eventId: "ev_p2_spec",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: sess.activeCardMessageId!,
      token: "t1",
      actionTag: "button",
      actionValue: { sessionId: sess.sessionId, action: "confirm_spec" },
      raw: {},
    });
    await h.service.handleCardAction({
      eventId: "ev_p2_gen_plan",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: sess.activeCardMessageId!,
      token: "t2",
      actionTag: "button",
      actionValue: { sessionId: sess.sessionId, action: "generate_plan" },
      raw: {},
    });
    await h.service.drain();
    await h.service.handleCardAction({
      eventId: "ev_p2_lock_plan",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: h.store.getSession(sess.sessionId)!.activeCardMessageId!,
      token: "t3",
      actionTag: "button",
      actionValue: { sessionId: sess.sessionId, action: "confirm_plan" },
      raw: {},
    });
    expect(h.store.getSession(sess.sessionId)?.status).toBe("PLAN_CONFIRMED");

    // 2. Click start_dev -> runs worktree implement + 1 auto-fix retry + fresh-context read-only review
    await h.service.handleCardAction({
      eventId: "ev_p2_start_dev",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: h.store.getSession(sess.sessionId)!.activeCardMessageId!,
      token: "t4",
      actionTag: "button",
      actionValue: { sessionId: sess.sessionId, action: "start_dev" },
      raw: {},
    });
    await h.service.drain();

    expect(createWorktree).toHaveBeenCalledTimes(1);
    expect(runVerify).toHaveBeenCalledTimes(2);
    // Call 3 (implement) & 4 (auto-fix) used mode="auto" + conv-p2; Call 5 (review) used fresh context (no conversationId) + mode="plan"
    expect(h.agyCalls[2].executionMode).toBe("auto");
    expect(h.agyCalls[2].conversationId).toBe("conv-p2");
    expect(h.agyCalls[3].executionMode).toBe("auto");
    expect(h.agyCalls[4].executionMode).toBe("plan");
    expect(h.agyCalls[4].conversationId).toBeUndefined();
    expect(h.store.getSession(sess.sessionId)?.status).toBe("DEV_WAITING_PR");

    // 3. Click create_pr -> pushes branch & creates PR
    await h.service.handleCardAction({
      eventId: "ev_p2_create_pr",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: h.store.getSession(sess.sessionId)!.activeCardMessageId!,
      token: "t5",
      actionTag: "button",
      actionValue: { sessionId: sess.sessionId, action: "create_pr" },
      raw: {},
    });
    expect(publishPr).toHaveBeenCalledTimes(1);
    const doneSess = h.store.getSession(sess.sessionId)!;
    expect(doneSess.status).toBe("PR_CREATED");
    expect(doneSess.prUrl).toBe("https://github.com/org/bio-workbench/pull/88");
    const prCardJson = JSON.stringify(h.updatedCards[h.updatedCards.length - 1].card);
    expect(prCardJson).toContain("https://github.com/org/bio-workbench/pull/88");
    expect(prCardJson).toContain("merge_pr");

    // 4. Click merge_pr -> merges PR, cleans worktree, and marks PR_MERGED
    const mergePr = vi.fn(async () => ({
      headSha: "cafebabe",
      syncedMain: true,
    }));
    (h.service as unknown as { worktreeOps: Record<string, unknown> }).worktreeOps = {
      ...(h.service as unknown as { worktreeOps: Record<string, unknown> }).worktreeOps,
      mergePrAndSyncMain: mergePr,
    };
    await h.service.handleCardAction({
      eventId: "ev_p2_merge_pr",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: doneSess.activeCardMessageId!,
      token: "t6",
      actionTag: "button",
      actionValue: { sessionId: sess.sessionId, action: "merge_pr" },
      raw: {},
    });
    await h.service.drain();
    expect(mergePr).toHaveBeenCalledTimes(1);
    expect(cleanupWt).toHaveBeenCalledTimes(1);
    expect(h.store.getSession(sess.sessionId)?.status).toBe("PR_MERGED");
    expect(JSON.stringify(h.updatedCards[h.updatedCards.length - 1].card)).toContain(
      "PR 已合并",
    );
    h.store.close();
  });

  it("handles /help, /projects, and HITL-gated /release dev|online flow", async () => {
    const h = createHarness({
      agyRunTurn: async () => ({
        ok: true,
        conversationId: "conv-rel",
        response: "已完成 dev 发布：v1.3.0-dev.1 已推送至 miaoda sprint/default。",
        durationMs: 12,
        unexpectedDirtyFiles: [],
      }),
    });

    (h.service as unknown as { worktreeOps: Record<string, unknown> }).worktreeOps = {
      ...(h.service as unknown as { worktreeOps: Record<string, unknown> }).worktreeOps,
      inspectRepoReleaseContext: vi.fn(async () => ({
        currentBranch: "main",
        headSha: "abc1234",
        latestTag: "v1.2.0",
        packageVersion: "1.3.0",
      })),
    };

    await h.service.handleMessage(
      makeMsg({ messageId: "om_help", content: "/help" }),
    );
    expect(h.sentTexts.some((t) => t.text.includes("/release dev"))).toBe(true);

    await h.service.handleMessage(
      makeMsg({ messageId: "om_rel_1", content: "/release dev 修复通知提醒" }),
    );
    const relSess = h.store.findSessionByRootMessage("om_rel_1")!;
    expect(relSess.status).toBe("RELEASE_PENDING");
    expect(relSess.topicSlug).toBe("dev");
    expect(JSON.stringify(h.sentCards[h.sentCards.length - 1].card)).toContain(
      "confirm_release",
    );
    // Must NOT run agy before explicit card confirmation
    expect(h.agyCalls).toHaveLength(0);

    await h.service.handleCardAction({
      eventId: "ev_rel_confirm",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: relSess.activeCardMessageId!,
      token: "tok_rel",
      actionTag: "button",
      actionValue: { sessionId: relSess.sessionId, action: "confirm_release" },
      raw: {},
    });
    await h.service.drain();

    expect(h.agyCalls).toHaveLength(1);
    expect(h.agyCalls[0].prompt).toContain("AGENTS.md");
    expect(h.store.getSession(relSess.sessionId)?.status).toBe("RELEASE_DONE");
    expect(JSON.stringify(h.updatedCards[h.updatedCards.length - 1].card)).toContain(
      "v1.3.0-dev.1",
    );

    // Sending /release online inside the existing thread also works
    await h.service.handleMessage(
      makeMsg({
        messageId: "om_rel_in_thread",
        rootId: "om_rel_1",
        content: "/release online",
      }),
    );
    const inThreadRel = h.store.findSessionByRootMessage("om_rel_in_thread")!;
    expect(inThreadRel.status).toBe("RELEASE_PENDING");
    expect(inThreadRel.topicSlug).toBe("online");
    expect(inThreadRel.projectSlug).toBe("local-app");
    h.store.close();
  });

  it("marks aborted release as warning card (orange) instead of green RELEASE_DONE", async () => {
    const h = createHarness({
      agyRunTurn: async () => ({
        ok: true,
        conversationId: "conv-rel-abort",
        response:
          "### 发布结果：已中止（未执行推送与打 Tag）\n原因：离线单测失败\n<release_status>aborted</release_status>",
        durationMs: 12,
        unexpectedDirtyFiles: [],
      }),
    });

    (h.service as unknown as { worktreeOps: Record<string, unknown> }).worktreeOps = {
      ...(h.service as unknown as { worktreeOps: Record<string, unknown> }).worktreeOps,
      inspectRepoReleaseContext: vi.fn(async () => ({
        currentBranch: "main",
        headSha: "abc1234",
        latestTag: "v1.0.1",
        packageVersion: "1.0.1",
      })),
    };

    await h.service.handleMessage(
      makeMsg({ messageId: "om_rel_abort", content: "/release dev" }),
    );
    const sess = h.store.findSessionByRootMessage("om_rel_abort")!;
    await h.service.handleCardAction({
      eventId: "ev_rel_abort",
      operatorId: "ou_eric",
      chatId: "oc_p2p_eric",
      messageId: sess.activeCardMessageId!,
      token: "tok_abort",
      actionTag: "button",
      actionValue: { sessionId: sess.sessionId, action: "confirm_release" },
      raw: {},
    });
    await h.service.drain();

    expect(h.store.getSession(sess.sessionId)?.status).toBe("FAILED");
    const cardJson = JSON.stringify(h.updatedCards[h.updatedCards.length - 1].card);
    expect(cardJson).toContain("发布已中止");
    expect(cardJson).toContain('"template":"orange"');
    expect(cardJson).not.toContain("<release_status>");
    expect(h.editedTexts.some((e) => e.text.includes("发布已中止"))).toBe(true);
    h.store.close();
  });
});
