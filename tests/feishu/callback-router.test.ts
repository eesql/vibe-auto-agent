import { describe, it, expect } from "vitest";
import { LedgerStore } from "../../src/ledger/state-machine.js";
import { handleCardCallback } from "../../src/feishu/callback-router.js";
import { buildHitlCard, countSummaryWords } from "../../src/feishu/cards.js";

describe("Feishu Card Builder (<= 100 words & templates)", () => {
  it("keeps card summary within 100 words and includes explicit G4 30-min notice", () => {
    const card = buildHitlCard("G4", {
      taskId: "t_1",
      appName: "enterprise-prj-mgmt",
      summary: "新增项目台账筛选，离线单测与本地 E2E 全绿，无 DB 变更。",
      docUrl: "https://lark.test/doc",
      commitId: "abc1234",
    });
    expect(card.header.title.content).toContain("t_1");
    expect(card.header.template).toBe("orange");
    expect(JSON.stringify(card)).toContain("30分钟");
    expect(countSummaryWords(card.summaryText)).toBeLessThanOrEqual(100);
  });

  it("truncates overly long summaries to <= 100 words across all card kinds", () => {
    const longSummary = Array.from({ length: 160 }, (_, i) => `word${i}`).join(" ");
    const kinds = [
      "G1",
      "G2",
      "G3",
      "G4",
      "AUTH_QR",
      "HEAVY_ESCALATION",
      "DELIVERED",
    ] as const;

    for (const kind of kinds) {
      const card = buildHitlCard(kind, {
        taskId: "t_long",
        appName: "enterprise-prj-mgmt",
        summary: longSummary,
        docUrl: "https://lark.test/doc",
        qrUrl: "https://lark.test/qr",
        commitId: "deadbeef",
      });
      expect(countSummaryWords(card.summaryText)).toBeLessThanOrEqual(100);
      expect(card.summaryText.endsWith("...")).toBe(true);
    }
  });

  it("uses expected status color templates for each card kind", () => {
    expect(buildHitlCard("G1", { taskId: "t1", appName: "app", summary: "ok" }).header.template).toBe("blue");
    expect(buildHitlCard("G3", { taskId: "t1", appName: "app", summary: "ok" }).header.template).toBe("blue");
    expect(buildHitlCard("G2", { taskId: "t1", appName: "app", summary: "ok" }).header.template).toBe("orange");
    expect(buildHitlCard("G4", { taskId: "t1", appName: "app", summary: "ok" }).header.template).toBe("orange");
    expect(buildHitlCard("AUTH_QR", { taskId: "t1", appName: "app", summary: "ok", qrUrl: "https://qr" }).header.template).toBe("orange");
    expect(buildHitlCard("HEAVY_ESCALATION", { taskId: "t1", appName: "app", summary: "ok" }).header.template).toBe("red");
    expect(buildHitlCard("DELIVERED", { taskId: "t1", appName: "app", summary: "ok" }).header.template).toBe("green");
  });
});

describe("Feishu Callback RBAC (Q4 Option A) & G4 Guards", () => {
  it("accepts G1/G3 from group users and enforces Eric-only on G2/G4", () => {
    const store = new LedgerStore(":memory:");
    store.createTask({ taskId: "t_1", appId: "app_1", title: "需求", requesterOpenId: "ou_biz" });
    store.transition("t_1", "TRIAGING", { level: "medium" });
    store.transition("t_1", "SPEC_DRAFTING", {});
    store.transition("t_1", "WAIT_SPEC_CONFIRM", { specPath: "s.md" });

    const g1 = handleCardCallback(
      { taskId: "t_1", gate: "G1", action: "approve", actorOpenId: "ou_biz" },
      { store, ericOpenId: "ou_eric" },
    );
    expect(g1.accepted).toBe(true);
    expect(store.getTask("t_1")?.state).toBe("PLANNING");

    store.transition("t_1", "WAIT_PLAN_CONFIRM", { planPath: "p.md" });
    const g2Denied = handleCardCallback(
      { taskId: "t_1", gate: "G2", action: "approve", actorOpenId: "ou_biz" },
      { store, ericOpenId: "ou_eric" },
    );
    expect(g2Denied.accepted).toBe(false);
    expect(g2Denied.reason).toMatch(/Eric/i);

    const g2Ok = handleCardCallback(
      { taskId: "t_1", gate: "G2", action: "approve", actorOpenId: "ou_eric" },
      { store, ericOpenId: "ou_eric" },
    );
    expect(g2Ok.accepted).toBe(true);
    expect(g2Ok.approvalToken?.gate).toBe("G2");
    expect(store.getTask("t_1")?.state).toBe("IMPLEMENTING");

    store.transition("t_1", "VERIFYING", {});
    store.transition("t_1", "ADV_REVIEW", {});
    store.transition("t_1", "WAIT_PREVIEW_ACCEPT", {});

    const g3Ok = handleCardCallback(
      { taskId: "t_1", gate: "G3", action: "approve", actorOpenId: "ou_group_user" },
      { store, ericOpenId: "ou_eric" },
    );
    expect(g3Ok.accepted).toBe(true);
    expect(store.getTask("t_1")?.state).toBe("WAIT_RELEASE_APPROVAL");

    const g4Denied = handleCardCallback(
      { taskId: "t_1", gate: "G4", action: "approve", actorOpenId: "ou_biz", nowMs: 1_000 },
      { store, ericOpenId: "ou_eric" },
    );
    expect(g4Denied.accepted).toBe(false);
    expect(g4Denied.reason).toMatch(/Eric/i);

    const g4Ok = handleCardCallback(
      { taskId: "t_1", gate: "G4", action: "approve", actorOpenId: "ou_eric", nowMs: 1_000 },
      { store, ericOpenId: "ou_eric" },
    );
    expect(g4Ok.accepted).toBe(true);
    expect(g4Ok.approvalToken?.gate).toBe("G4");
    expect(store.getTask("t_1")?.state).toBe("RELEASING");
  });

  it("rejects stale G4 first-click at 30 minutes, replay, parallel clicks, and SHA drift", () => {
    const store = new LedgerStore(":memory:");
    const baseMs = 1_000_000;
    store.createTask({ taskId: "t_g4", appId: "app_1", title: "发布", requesterOpenId: "ou_biz", nowMs: baseMs });
    store.transition("t_g4", "TRIAGING", { level: "light", nowMs: baseMs });
    store.transition("t_g4", "SPEC_DRAFTING", { nowMs: baseMs });
    store.transition("t_g4", "WAIT_SPEC_CONFIRM", { specPath: "s.md", nowMs: baseMs });
    store.transition("t_g4", "IMPLEMENTING", { commitId: "sha_expected", intentHash: "hash_expected", nowMs: baseMs });
    store.transition("t_g4", "VERIFYING", { nowMs: baseMs });
    store.transition("t_g4", "ADV_REVIEW", { nowMs: baseMs });
    store.transition("t_g4", "WAIT_PREVIEW_ACCEPT", { nowMs: baseMs });
    store.transition("t_g4", "WAIT_RELEASE_APPROVAL", { g4IssuedAtMs: baseMs, nowMs: baseMs });

    // Stale first-click at exactly 30 minutes
    const stale = handleCardCallback(
      {
        taskId: "t_g4",
        gate: "G4",
        action: "approve",
        actorOpenId: "ou_eric",
        commitId: "sha_expected",
        cardIssuedAtMs: baseMs,
        nowMs: baseMs + 30 * 60 * 1000,
      },
      { store, ericOpenId: "ou_eric", currentCommitId: "sha_expected" },
    );
    expect(stale.accepted).toBe(false);
    expect(stale.code).toBe("STALE_G4_CARD");

    // SHA drift rejection
    const drifted = handleCardCallback(
      {
        taskId: "t_g4",
        gate: "G4",
        action: "approve",
        actorOpenId: "ou_eric",
        commitId: "sha_old",
        cardIssuedAtMs: baseMs,
        nowMs: baseMs + 60_000,
      },
      { store, ericOpenId: "ou_eric", currentCommitId: "sha_expected" },
    );
    expect(drifted.accepted).toBe(false);
    expect(drifted.code).toBe("SHA_DRIFT");

    // Valid click succeeds
    const valid = handleCardCallback(
      {
        taskId: "t_g4",
        gate: "G4",
        action: "approve",
        actorOpenId: "ou_eric",
        commitId: "sha_expected",
        eventId: "evt_1",
        cardIssuedAtMs: baseMs,
        nowMs: baseMs + 60_000,
      },
      { store, ericOpenId: "ou_eric", currentCommitId: "sha_expected" },
    );
    expect(valid.accepted).toBe(true);

    // Parallel / replayed click rejected
    const replay = handleCardCallback(
      {
        taskId: "t_g4",
        gate: "G4",
        action: "approve",
        actorOpenId: "ou_eric",
        commitId: "sha_expected",
        eventId: "evt_1",
        cardIssuedAtMs: baseMs,
        nowMs: baseMs + 61_000,
      },
      { store, ericOpenId: "ou_eric", currentCommitId: "sha_expected" },
    );
    expect(replay.accepted).toBe(false);
  });

  it("rejects spoofed signature, missing task, and wrong state", () => {
    const store = new LedgerStore(":memory:");
    store.createTask({ taskId: "t_sec", appId: "app_1", title: "安全", requesterOpenId: "ou_biz" });

    const spoofed = handleCardCallback(
      { taskId: "t_sec", gate: "G1", action: "approve", actorOpenId: "ou_eric", signatureValid: false },
      { store, ericOpenId: "ou_eric" },
    );
    expect(spoofed.accepted).toBe(false);
    expect(spoofed.code).toBe("INVALID_SIGNATURE");

    const missing = handleCardCallback(
      { taskId: "t_missing", gate: "G1", action: "approve", actorOpenId: "ou_eric" },
      { store, ericOpenId: "ou_eric" },
    );
    expect(missing.accepted).toBe(false);
    expect(missing.code).toBe("TASK_NOT_FOUND");

    const wrongState = handleCardCallback(
      { taskId: "t_sec", gate: "G1", action: "approve", actorOpenId: "ou_eric" },
      { store, ericOpenId: "ou_eric" },
    );
    expect(wrongState.accepted).toBe(false);
    expect(wrongState.code).toBe("INVALID_STATE");
  });
});
