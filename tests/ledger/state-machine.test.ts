import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import {
  LedgerStore,
  WORKFLOW_STATES,
  type WorkflowState,
} from "../../src/ledger/state-machine.js";
import { BaseMirror } from "../../src/ledger/base-mirror.js";
import type { ExecFn } from "../../src/lark/cli-runner.js";

describe("LedgerStore 20-state machine", () => {
  it("defines all 20 workflow states", () => {
    const expected: WorkflowState[] = [
      "INTAKE",
      "WAITING_AUTH",
      "TRIAGING",
      "ESCALATED_TO_HUMAN",
      "SPEC_DRAFTING",
      "WAIT_SPEC_CONFIRM",
      "PLANNING",
      "WAIT_PLAN_CONFIRM",
      "IMPLEMENTING",
      "VERIFYING",
      "ADV_REVIEW",
      "WAIT_PREVIEW_ACCEPT",
      "WAIT_RELEASE_APPROVAL",
      "RELEASING",
      "WAIT_SERVER_APPROVAL",
      "POST_RELEASE_VERIFY",
      "CANARY_WATCH",
      "ROLLING_BACK",
      "DONE",
      "FAILED_OR_ROLLBACK",
    ];
    expect(WORKFLOW_STATES).toHaveLength(20);
    expect(new Set(WORKFLOW_STATES)).toEqual(new Set(expected));
  });

  it("allows light task to skip WAIT_PLAN_CONFIRM (Q1 Option A) while medium task requires PLANNING", () => {
    const store = new LedgerStore(":memory:");
    const light = store.createTask({
      taskId: "t_light",
      appId: "app_1",
      title: "筛选排序",
      requesterOpenId: "ou_biz",
    });
    store.transition(light.taskId, "TRIAGING", { level: "light" });
    store.transition(light.taskId, "SPEC_DRAFTING", {});
    store.transition(light.taskId, "WAIT_SPEC_CONFIRM", {
      specPath: "docs/superpowers/specs/2026-12-12-a-design.md",
    });
    const next = store.transition(light.taskId, "IMPLEMENTING", {
      gateApproved: "G1",
    });
    expect(next.state).toBe("IMPLEMENTING");

    const med = store.createTask({
      taskId: "t_med",
      appId: "app_1",
      title: "新增风险字段",
      requesterOpenId: "ou_biz",
    });
    store.transition(med.taskId, "TRIAGING", { level: "medium" });
    store.transition(med.taskId, "SPEC_DRAFTING", {});
    store.transition(med.taskId, "WAIT_SPEC_CONFIRM", {
      specPath: "docs/superpowers/specs/2026-12-12-b-design.md",
    });
    expect(() =>
      store.transition(med.taskId, "IMPLEMENTING", { gateApproved: "G1" }),
    ).toThrow(/PLANNING/);

    const planned = store.transition(med.taskId, "PLANNING", {});
    expect(planned.state).toBe("PLANNING");
    store.transition(med.taskId, "WAIT_PLAN_CONFIRM", {
      planPath: "docs/superpowers/plans/2026-12-12-b.md",
    });
    const medImpl = store.transition(med.taskId, "IMPLEMENTING", {
      gateApproved: "G2",
    });
    expect(medImpl.state).toBe("IMPLEMENTING");
    store.close();
  });

  it("enforces heavy escalation terminal state and app_id release mutex", () => {
    const store = new LedgerStore(":memory:");
    const heavy = store.createTask({
      taskId: "t_h",
      appId: "app_1",
      title: "重构绩效",
      requesterOpenId: "ou_biz",
    });
    store.transition(heavy.taskId, "TRIAGING", { level: "heavy" });
    store.transition(heavy.taskId, "ESCALATED_TO_HUMAN", {
      matchedRedlines: ["R1", "R3"],
    });
    expect(() => store.transition(heavy.taskId, "SPEC_DRAFTING", {})).toThrow(
      /illegal transition/i,
    );

    expect(store.acquireReleaseLock("app_1", "t_1")).toBe(true);
    expect(store.acquireReleaseLock("app_1", "t_2")).toBe(false);
    store.releaseReleaseLock("app_1", "t_1");
    expect(store.acquireReleaseLock("app_1", "t_2")).toBe(true);
    store.close();
  });

  it("validates both mvp and v1 release profiles including CANARY_WATCH and ROLLING_BACK", () => {
    const store = new LedgerStore(":memory:");

    const advanceToPostRelease = (
      taskId: string,
      releaseProfile: "mvp" | "v1",
    ) => {
      store.createTask({
        taskId,
        appId: "app_1",
        title: `Release ${releaseProfile}`,
        requesterOpenId: "ou_biz",
        releaseProfile,
      });
      store.transition(taskId, "TRIAGING", { level: "light" });
      store.transition(taskId, "SPEC_DRAFTING", {});
      store.transition(taskId, "WAIT_SPEC_CONFIRM", {});
      store.transition(taskId, "IMPLEMENTING", {});
      store.transition(taskId, "VERIFYING", {});
      store.transition(taskId, "ADV_REVIEW", {});
      store.transition(taskId, "WAIT_PREVIEW_ACCEPT", {});
      store.transition(taskId, "WAIT_RELEASE_APPROVAL", {});
      store.transition(taskId, "RELEASING", {});
      store.transition(taskId, "WAIT_SERVER_APPROVAL", {});
      store.transition(taskId, "RELEASING", {});
      store.transition(taskId, "POST_RELEASE_VERIFY", {});
    };

    advanceToPostRelease("t_mvp", "mvp");
    expect(() => store.transition("t_mvp", "CANARY_WATCH", {})).toThrow(
      /illegal transition/i,
    );
    expect(store.transition("t_mvp", "DONE", {}).state).toBe("DONE");
    expect(() => store.transition("t_mvp", "RELEASING", {})).toThrow(
      /illegal transition/i,
    );

    advanceToPostRelease("t_v1", "v1");
    expect(store.transition("t_v1", "CANARY_WATCH", {}).state).toBe(
      "CANARY_WATCH",
    );
    expect(store.transition("t_v1", "ROLLING_BACK", {}).state).toBe(
      "ROLLING_BACK",
    );
    expect(store.transition("t_v1", "POST_RELEASE_VERIFY", {}).state).toBe(
      "POST_RELEASE_VERIFY",
    );
    expect(store.transition("t_v1", "CANARY_WATCH", {}).state).toBe(
      "CANARY_WATCH",
    );
    expect(store.transition("t_v1", "DONE", {}).state).toBe("DONE");
    store.close();
  });

  it("derives G4 expiry from card issuance, binds commitId, and enforces single-use intent_hash & 30-min TTL", () => {
    const store = new LedgerStore(":memory:");
    store.createTask({
      taskId: "t_r",
      appId: "app_1",
      title: "发布",
      requesterOpenId: "ou_biz",
    });
    const tok = store.issueApprovalToken({
      taskId: "t_r",
      gate: "G4",
      approverOpenId: "ou_eric",
      commitId: "abc1234",
      intentHash: "hash_v1",
      issuedAtMs: 1_000_000,
    });
    expect(tok.expiresAtMs).toBe(1_000_000 + 30 * 60 * 1000);
    expect(tok.consumedAtMs).toBeNull();

    // Wrong intent_hash is rejected
    expect(() =>
      store.consumeApprovalToken({
        tokenId: tok.tokenId,
        intentHash: "hash_tampered",
        nowMs: 1_000_500,
        actorOpenId: "ou_eric",
      }),
    ).toThrow(/intent_hash/i);

    // Valid consumption succeeds once
    const consumed = store.consumeApprovalToken({
      tokenId: tok.tokenId,
      intentHash: "hash_v1",
      nowMs: 1_000_500,
      actorOpenId: "ou_eric",
    });
    expect(consumed.consumedAtMs).toBe(1_000_500);

    // Replay is rejected
    expect(() =>
      store.consumeApprovalToken({
        tokenId: tok.tokenId,
        intentHash: "hash_v1",
        nowMs: 1_000_600,
        actorOpenId: "ou_eric",
      }),
    ).toThrow(/already consumed/i);

    // Expired token is rejected
    const expiredTok = store.issueApprovalToken({
      taskId: "t_r",
      gate: "G4",
      approverOpenId: "ou_eric",
      commitId: "abc1234",
      intentHash: "hash_v2",
      issuedAtMs: 2_000_000,
    });
    expect(() =>
      store.consumeApprovalToken({
        tokenId: expiredTok.tokenId,
        intentHash: "hash_v2",
        nowMs: 2_000_000 + 30 * 60 * 1000 + 1,
        actorOpenId: "ou_eric",
      }),
    ).toThrow(/expired/i);

    store.close();
  });

  it("persists resume_state across WAITING_AUTH without resetting to INTAKE", () => {
    const store = new LedgerStore(":memory:");
    store.createTask({
      taskId: "t_auth",
      appId: "app_1",
      title: "Auth resume",
      requesterOpenId: "ou_biz",
    });
    store.transition("t_auth", "TRIAGING", { level: "light" });
    store.transition("t_auth", "SPEC_DRAFTING", {});

    const waiting = store.transition("t_auth", "WAITING_AUTH", {});
    expect(waiting.state).toBe("WAITING_AUTH");
    expect(waiting.resumeState).toBe("SPEC_DRAFTING");

    // Must not blindly reset to INTAKE
    expect(() => store.transition("t_auth", "INTAKE", {})).toThrow(
      /resume_state/i,
    );

    const resumed = store.transition("t_auth", "SPEC_DRAFTING", {});
    expect(resumed.state).toBe("SPEC_DRAFTING");
    expect(resumed.resumeState).toBeNull();
    store.close();
  });

  it("reopens a file-backed ledger after interruption and reclaims locks only after reconciliation", () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-ledger-"));
    const dbPath = join(dir, "ledger.sqlite");
    try {
      const store1 = new LedgerStore(dbPath);
      store1.createTask({
        taskId: "t_persist",
        appId: "app_1",
        title: "Persist test",
        requesterOpenId: "ou_biz",
      });
      store1.transition("t_persist", "TRIAGING", { level: "light" });
      expect(store1.acquireReleaseLock("app_1", "t_persist", 5000)).toBe(true);
      store1.recordRelease({
        releaseId: "rel_1",
        taskId: "t_persist",
        appId: "app_1",
        commitId: "c123",
        branch: "sprint/default",
        status: "pending",
        idempotencyKey: "idem_1",
      });
      store1.close();

      // Reopen after simulated crash/restart
      const store2 = new LedgerStore(dbPath);
      const task = store2.getTask("t_persist");
      expect(task?.state).toBe("TRIAGING");
      expect(store2.acquireReleaseLock("app_1", "t_other")).toBe(false);

      // Cannot reclaim lock before reconciliation
      expect(
        store2.reconcileReleaseLock("app_1", "t_persist", false),
      ).toBe(false);
      expect(store2.acquireReleaseLock("app_1", "t_other")).toBe(false);

      // Reclaim succeeds after reconciliation
      expect(
        store2.reconcileReleaseLock("app_1", "t_persist", true),
      ).toBe(true);
      expect(store2.acquireReleaseLock("app_1", "t_other")).toBe(true);
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists a versioned Base outbox and retries offline snapshots without stale overwrites or blocking", async () => {
    const store = new LedgerStore(":memory:");
    const t1 = store.createTask({
      taskId: "t_base",
      appId: "app_1",
      title: "Base mirror test",
      requesterOpenId: "ou_biz",
    });

    const failingExec: ExecFn = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "Base API unavailable",
    });

    const failingMirror = new BaseMirror({
      appToken: "bascn_1",
      tableId: "tbl_1",
      execFn: failingExec,
      store,
    });

    // Non-throwing when Base fails
    await expect(failingMirror.syncTaskSnapshot(t1)).resolves.toBeUndefined();
    const pending1 = store.getPendingBaseOutbox();
    expect(pending1).toHaveLength(1);
    expect(pending1[0].version).toBe(t1.version);

    // Advance task to newer version
    const t2 = store.transition("t_base", "TRIAGING", { level: "light" });
    expect(t2.version).toBeGreaterThan(t1.version);

    // Enqueueing a stale snapshot must NOT overwrite newer version in outbox
    store.enqueueBaseOutbox(t2);
    store.enqueueBaseOutbox(t1);
    const pending2 = store.getPendingBaseOutbox();
    expect(pending2).toHaveLength(1);
    expect(pending2[0].version).toBe(t2.version);

    // Retry with working transport succeeds and clears pending outbox
    const calls: string[][] = [];
    const okExec: ExecFn = async (_cmd, args) => {
      calls.push(args);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { record_id: "rec_1" } }),
        stderr: "",
      };
    };
    const okMirror = new BaseMirror({
      appToken: "bascn_1",
      tableId: "tbl_1",
      execFn: okExec,
      store,
    });
    const retryResult = await okMirror.retryPendingOutbox();
    expect(retryResult).toEqual({ synced: 1, failed: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("+record-upsert");
    expect(store.getPendingBaseOutbox()).toHaveLength(0);
    store.close();
  });
});
