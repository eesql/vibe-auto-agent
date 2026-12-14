import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import { auditFourPermissions } from "../../src/spark/access-auditor.js";
import {
  computeReleaseIntentHash,
  executeRelease,
  InMemoryWriteIntentStore,
  ReleaseError,
  resumeRelease,
} from "../../src/spark/release-adapter.js";
import {
  executeForwardRevert,
  RollbackError,
  triggerAutoPostReleaseHealthCheck,
  triggerOneClickRollback,
} from "../../src/spark/rollback.js";
import { LedgerStore } from "../../src/ledger/state-machine.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Spark Release Adapter & Four-Permission Auditor", () => {
  it("pauses on PENDING approval node and never creates a duplicate release", async () => {
    const cli = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, release_id: "rel_99" })
      .mockResolvedValueOnce({
        ok: true,
        release: {
          release_id: "rel_99",
          status: "running",
          current_node_info: {
            current_status: "PENDING",
            approval_url: "https://lark.test/approve/99",
          },
        },
      });

    const res = await executeRelease(
      {
        taskId: "t_rel",
        appId: "app_17jnvu22b33",
        appType: "full_stack",
        branch: "sprint/default",
        applyReason: "新增项目台账状态筛选",
        commitId: "abc1234",
        approvalToken: {
          tokenId: "tok_1",
          taskId: "t_rel",
          gate: "G4",
          approverOpenId: "ou_eric",
          commitId: "abc1234",
          expiresAtMs: Date.now() + 60_000,
        },
        ericOpenId: "ou_eric",
      },
      {
        runCli: cli,
        runGit: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
      },
    );

    expect(res.status).toBe("pending_approval");
    expect(res.releaseId).toBe("rel_99");
    expect(res.approvalUrl).toBe("https://lark.test/approve/99");
    expect(cli).toHaveBeenCalledTimes(2);
    expect(cli.mock.calls[0][0]).toContain("--apply-reason");
  });

  it("flags chat group oc_xxx mistakenly added to sys_admin role", async () => {
    const cli = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, scope: "org" }) // +access-scope-get
      .mockResolvedValueOnce({ ok: true, items: [] }) // +member-list
      .mockResolvedValueOnce({
        ok: true,
        items: [{ role_id: "r_admin", code: "sys_admin" }],
      }) // +role-list
      .mockResolvedValueOnce({
        ok: true,
        items: [{ member_type: "chat", id: "oc_group_1" }],
      }); // +role-member-list

    const audit = await auditFourPermissions("app_17jnvu22b33", { runCli: cli });
    expect(audit.passed).toBe(false);
    expect(audit.findings[0].severity).toBe("critical");
    expect(audit.findings[0].message).toContain("oc_group_1");
  });

  it("binds G4 to diff, target SHA, debug flags, and permissions, and enforces single-use consumedAtMs", async () => {
    const baseReq = {
      taskId: "t_g4",
      appId: "app_17jnvu22b33",
      appType: "full_stack" as const,
      branch: "sprint/default",
      applyReason: "绑定 G4 意图哈希",
      commitId: "sha_target_1",
      diffHash: "diff_111",
      permissionSnapshotHash: "perm_222",
      debugFlags: {},
      ericOpenId: "ou_eric",
    };

    const intentHash = computeReleaseIntentHash(baseReq);

    // 1. Mismatched intentHash (e.g. diff/permissions drifted after approval)
    await expect(
      executeRelease(
        {
          ...baseReq,
          diffHash: "diff_TAMPERED",
          approvalToken: {
            tokenId: "tok_g4_1",
            taskId: "t_g4",
            gate: "G4",
            approverOpenId: "ou_eric",
            commitId: "sha_target_1",
            intentHash,
            expiresAtMs: Date.now() + 60_000,
          },
        },
        { runCli: vi.fn(), runGit: vi.fn() },
      ),
    ).rejects.toMatchObject({ code: "INTENT_HASH_MISMATCH" });

    // 2. Active debug flag (e.g. DEV_SINGLE_ACTOR_APPROVAL) blocked before release
    await expect(
      executeRelease(
        {
          ...baseReq,
          debugFlags: { DEV_SINGLE_ACTOR_APPROVAL: true },
          approvalToken: {
            tokenId: "tok_g4_2",
            taskId: "t_g4",
            gate: "G4",
            approverOpenId: "ou_eric",
            commitId: "sha_target_1",
            intentHash: computeReleaseIntentHash({
              ...baseReq,
              debugFlags: { DEV_SINGLE_ACTOR_APPROVAL: true },
            }),
            expiresAtMs: Date.now() + 60_000,
          },
        },
        { runCli: vi.fn(), runGit: vi.fn() },
      ),
    ).rejects.toMatchObject({ code: "DEBUG_FLAG_FORBIDDEN" });

    // 3. Reused token (consumedAtMs already set) rejected
    await expect(
      executeRelease(
        {
          ...baseReq,
          approvalToken: {
            tokenId: "tok_g4_3",
            taskId: "t_g4",
            gate: "G4",
            approverOpenId: "ou_eric",
            commitId: "sha_target_1",
            intentHash,
            consumedAtMs: Date.now() - 1000,
            expiresAtMs: Date.now() + 60_000,
          },
        },
        { runCli: vi.fn(), runGit: vi.fn() },
      ),
    ).rejects.toMatchObject({ code: "REUSED_APPROVAL_TOKEN" });
  });

  it("requires separate confirmation for irreversible migration and verifies pre/post migration", async () => {
    const req = {
      taskId: "t_mig",
      appId: "app_17jnvu22b33",
      appType: "full_stack" as const,
      branch: "sprint/default",
      applyReason: "Additive DDL migration",
      commitId: "sha_mig_1",
      approvalToken: {
        tokenId: "tok_mig_g4",
        taskId: "t_mig",
        gate: "G4" as const,
        approverOpenId: "ou_eric",
        commitId: "sha_mig_1",
        expiresAtMs: Date.now() + 60_000,
      },
      ericOpenId: "ou_eric",
      dbMigration: {
        required: true,
        irreversible: true,
        // missing separate migrationConfirmedByEric / migrationToken
      },
    };

    await expect(
      executeRelease(req, { runCli: vi.fn(), runGit: vi.fn() }),
    ).rejects.toMatchObject({ code: "MIGRATION_CONFIRMATION_REQUIRED" });

    // Post-migration verification mismatch blocks release before +release-create
    const cli = vi.fn().mockResolvedValue({ ok: true });
    await expect(
      executeRelease(
        {
          ...req,
          dbMigration: {
            required: true,
            irreversible: true,
            confirmedByEric: true,
          },
        },
        {
          runCli: cli,
          runGit: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
          verifyMigrationPre: vi.fn().mockResolvedValue({ ok: true }),
          verifyMigrationPost: vi.fn().mockResolvedValue({ ok: false, reason: "schema checksum mismatch" }),
        },
      ),
    ).rejects.toMatchObject({ code: "MIGRATION_VERIFY_FAILED" });

    expect(cli).toHaveBeenCalledWith(["apps", "+db-env-migrate", "--app-id", "app_17jnvu22b33"]);
    expect(cli).not.toHaveBeenCalledWith(expect.arrayContaining(["+release-create"]));
  });

  it("persists write intent, enters RECONCILE_REQUIRED on dispatch crash without blind retries, and resumes via saved releaseId", async () => {
    const intentStore = new InMemoryWriteIntentStore();
    const crashingCli = vi.fn().mockRejectedValueOnce(new Error("ETIMEDOUT during +release-create"));

    await expect(
      executeRelease(
        {
          taskId: "t_crash",
          appId: "app_17jnvu22b33",
          appType: "html",
          branch: "sprint/default",
          commitId: "sha_crash_1",
          approvalToken: {
            tokenId: "tok_crash",
            taskId: "t_crash",
            gate: "G4",
            approverOpenId: "ou_eric",
            commitId: "sha_crash_1",
            expiresAtMs: Date.now() + 60_000,
          },
          ericOpenId: "ou_eric",
        },
        {
          runCli: crashingCli,
          runGit: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
          intentStore,
        },
      ),
    ).rejects.toMatchObject({ code: "RECONCILE_REQUIRED" });

    // Never blindly retried +release-create
    expect(crashingCli).toHaveBeenCalledTimes(1);
    const intents = intentStore.listByTask("t_crash");
    expect(intents.some((i) => i.status === "RECONCILE_REQUIRED")).toBe(true);

    // Now test PENDING -> resumeRelease using saved releaseId only
    const ledger = new LedgerStore(":memory:");
    ledger.createTask({
      taskId: "t_resume",
      appId: "app_17jnvu22b33",
      title: "Resume test",
      requesterOpenId: "ou_req",
    });
    const resumeReq = {
      taskId: "t_resume",
      appId: "app_17jnvu22b33",
      appType: "full_stack" as const,
      branch: "sprint/default",
      applyReason: "Resume release test",
      commitId: "sha_res_1",
      ericOpenId: "ou_eric",
    };
    const g4 = ledger.issueApprovalToken({
      taskId: "t_resume",
      gate: "G4",
      approverOpenId: "ou_eric",
      commitId: "sha_res_1",
      intentHash: computeReleaseIntentHash(resumeReq),
    });

    const firstCli = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, release_id: "rel_saved_1" })
      .mockResolvedValueOnce({
        ok: true,
        release: {
          release_id: "rel_saved_1",
          status: "running",
          current_node_info: {
            current_status: "PENDING",
            approval_url: "https://lark.test/approve/saved_1",
          },
        },
      });

    const pending = await executeRelease(
      {
        ...resumeReq,
        approvalToken: g4,
      },
      {
        runCli: firstCli,
        runGit: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
        ledger,
        intentStore,
      },
    );
    expect(pending.status).toBe("pending_approval");

    const resumeCli = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        release: {
          release_id: "rel_saved_1",
          status: "finished",
          commit_id: "sha_res_1",
          online_url: "https://app.feishuapp.com/app_17jnvu22b33",
        },
      })
      // 4-permission audit calls after finished
      .mockResolvedValueOnce({ ok: true, scope: "tenant" })
      .mockResolvedValueOnce({ ok: true, items: [{ member_type: "user", id: "ou_1" }] })
      .mockResolvedValueOnce({ ok: true, items: [{ role_id: "r_admin", code: "sys_admin" }] })
      .mockResolvedValueOnce({ ok: true, items: [{ member_type: "user", id: "ou_eric" }] });

    const resumeGit = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });

    const finished = await resumeRelease("t_resume", {
      runCli: resumeCli,
      runGit: resumeGit,
      ledger,
      intentStore,
    });

    expect(finished.status).toBe("finished");
    expect(finished.releaseId).toBe("rel_saved_1");
    expect(finished.onlineUrl).toBe("https://app.feishuapp.com/app_17jnvu22b33");
    // Must NEVER call +release-create on resume
    expect(resumeCli).not.toHaveBeenCalledWith(expect.arrayContaining(["+release-create"]));
    // Must perform 4-way Git sync after finished
    expect(resumeGit).toHaveBeenCalledWith(["fetch", "miaoda"]);
    expect(resumeGit).toHaveBeenCalledWith(["merge", "--ff-only", "miaoda/main"]);
    expect(resumeGit).toHaveBeenCalledWith(["push", "origin", "main"]);
    ledger.close();
  });

  it("handles rejection, polling timeout, branch drift, and SPEC_BACKFILL_PENDING without reverting release", async () => {
    // 1. Branch drift blocks release
    await expect(
      executeRelease(
        {
          taskId: "t_drift",
          appId: "app_17jnvu22b33",
          appType: "html",
          branch: "sprint/default",
          commitId: "sha_expected",
          approvalToken: {
            tokenId: "tok_drift",
            taskId: "t_drift",
            gate: "G4",
            approverOpenId: "ou_eric",
            commitId: "sha_expected",
            expiresAtMs: Date.now() + 60_000,
          },
          ericOpenId: "ou_eric",
        },
        {
          runCli: vi.fn(),
          runGit: vi.fn(async (args: string[]) => {
            if (args[0] === "rev-parse" && args[1] === "miaoda/sprint/default") {
              return { exitCode: 0, stdout: "sha_DRIFTED_REMOTE\n", stderr: "" };
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          }),
        },
      ),
    ).rejects.toMatchObject({ code: "BRANCH_DRIFT" });

    // 2. Rejection -> RELEASE_FAILED
    const rejectCli = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, release_id: "rel_rej" })
      .mockResolvedValueOnce({
        ok: true,
        release: {
          release_id: "rel_rej",
          status: "rejected",
          current_node_info: { current_status: "REJECTED" },
        },
      });

    await expect(
      executeRelease(
        {
          taskId: "t_rej",
          appId: "app_17jnvu22b33",
          appType: "html",
          branch: "sprint/default",
          commitId: "sha_rej",
          approvalToken: {
            tokenId: "tok_rej",
            taskId: "t_rej",
            gate: "G4",
            approverOpenId: "ou_eric",
            commitId: "sha_rej",
            expiresAtMs: Date.now() + 60_000,
          },
          ericOpenId: "ou_eric",
        },
        {
          runCli: rejectCli,
          runGit: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
        },
      ),
    ).rejects.toMatchObject({ code: "RELEASE_FAILED" });

    // 3. Timeout -> RELEASE_TIMEOUT
    const timeoutCli = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, release_id: "rel_to" })
      .mockResolvedValue({
        ok: true,
        release: { release_id: "rel_to", status: "running" },
      });

    await expect(
      executeRelease(
        {
          taskId: "t_to",
          appId: "app_17jnvu22b33",
          appType: "html",
          branch: "sprint/default",
          commitId: "sha_to",
          approvalToken: {
            tokenId: "tok_to",
            taskId: "t_to",
            gate: "G4",
            approverOpenId: "ou_eric",
            commitId: "sha_to",
            expiresAtMs: Date.now() + 60_000,
          },
          ericOpenId: "ou_eric",
        },
        {
          runCli: timeoutCli,
          runGit: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
          maxPolls: 2,
          pollIntervalMs: 0,
        },
      ),
    ).rejects.toMatchObject({ code: "RELEASE_TIMEOUT" });

    // 4. Spec backfill failure -> SPEC_BACKFILL_PENDING, release still finished
    const dir = makeTempDir("vibe-backfill-");
    const livingSpecPath = path.join(dir, "spec.md");
    const missingTaskSpecPath = path.join(dir, "missing-task-spec.md");
    const agentsMdPath = path.join(dir, "AGENTS.md");
    fs.writeFileSync(agentsMdPath, "# AGENTS\nImmutable\n", "utf8");

    const okCli = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, release_id: "rel_ok_bf" })
      .mockResolvedValueOnce({
        ok: true,
        release: { release_id: "rel_ok_bf", status: "finished", commit_id: "sha_bf" },
      })
      .mockResolvedValueOnce({ ok: true, scope: "tenant" })
      .mockResolvedValueOnce({ ok: true, items: [{ member_type: "user", id: "ou_1" }] })
      .mockResolvedValueOnce({ ok: true, items: [{ role_id: "r_admin", code: "sys_admin" }] })
      .mockResolvedValueOnce({ ok: true, items: [{ member_type: "user", id: "ou_eric" }] });

    const res = await executeRelease(
      {
        taskId: "t_bf",
        appId: "app_17jnvu22b33",
        appType: "html",
        branch: "sprint/default",
        commitId: "sha_bf",
        livingSpecPath,
        taskSpecPath: missingTaskSpecPath,
        specSummary: "Test backfill failure",
        approvalToken: {
          tokenId: "tok_bf",
          taskId: "t_bf",
          gate: "G4",
          approverOpenId: "ou_eric",
          commitId: "sha_bf",
          expiresAtMs: Date.now() + 60_000,
        },
        ericOpenId: "ou_eric",
      },
      {
        runCli: okCli,
        runGit: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }),
      },
    );

    expect(res.status).toBe("finished");
    expect(res.specBackfillStatus).toBe("SPEC_BACKFILL_PENDING");
    expect(fs.readFileSync(agentsMdPath, "utf8")).toBe("# AGENTS\nImmutable\n");
  });
});

describe("Forward-Revert Rollback (Offline Rehearsal MVP)", () => {
  it("executes forward-revert with added, deleted, and renamed files achieving exact tree equality and honest scope labeling", async () => {
    const root = makeTempDir("vibe-rollback-");
    const remoteBare = path.join(root, "miaoda.git");
    const worktree = path.join(root, "worktree");

    fs.mkdirSync(remoteBare);
    git(remoteBare, ["init", "--bare"]);

    fs.mkdirSync(worktree);
    git(worktree, ["init", "-b", "sprint/default"]);
    git(worktree, ["config", "user.email", "test@example.com"]);
    git(worktree, ["config", "user.name", "Test User"]);

    // Good commit (to revert back to): has keep.txt and old-name.txt
    fs.writeFileSync(path.join(worktree, "keep.txt"), "v1\n");
    fs.writeFileSync(path.join(worktree, "old-name.txt"), "rename-me\n");
    fs.writeFileSync(path.join(worktree, "to-delete-in-bad.txt"), "restore-me\n");
    git(worktree, ["add", "."]);
    git(worktree, ["commit", "-m", "good release"]);
    const goodCommit = git(worktree, ["rev-parse", "HEAD"]);
    const goodTree = git(worktree, ["rev-parse", `${goodCommit}^{tree}`]);

    // Bad commit: modifies keep.txt, adds new-bad.txt, deletes to-delete-in-bad.txt, renames old-name.txt -> new-name.txt
    fs.writeFileSync(path.join(worktree, "keep.txt"), "v2-broken\n");
    fs.writeFileSync(path.join(worktree, "new-bad.txt"), "should-disappear\n");
    git(worktree, ["rm", "to-delete-in-bad.txt"]);
    git(worktree, ["mv", "old-name.txt", "new-name.txt"]);
    git(worktree, ["add", "."]);
    git(worktree, ["commit", "-m", "bad release"]);

    git(worktree, ["remote", "add", "miaoda", remoteBare]);
    git(worktree, ["push", "miaoda", "sprint/default"]);

    const cli = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, release_id: "rel_rollback_1" })
      .mockResolvedValueOnce({
        ok: true,
        release: { release_id: "rel_rollback_1", status: "finished", commit_id: "ignored_in_mock" },
      });

    const result = await executeForwardRevert(
      {
        taskId: "t_rb_1",
        appId: "app_17jnvu22b33",
        appType: "full_stack",
        worktreeDir: worktree,
        failedReleaseId: "rel_bad",
        lastGoodReleaseId: "rel_good",
        lastGoodCommitId: goodCommit,
        ericOpenId: "ou_eric",
        rollbackApprovalToken: {
          tokenId: "tok_rb_1",
          taskId: "t_rb_1",
          gate: "SINGLE_HIGH_RISK",
          approverOpenId: "ou_eric",
          commitId: goodCommit,
          expiresAtMs: Date.now() + 60_000,
        },
      },
      { runCli: cli },
    );

    expect(result.releaseId).toBe("rel_rollback_1");
    expect(result.rehearsalOnly).toBe(true);
    expect(result.targetTree).toBe(goodTree);
    expect(git(worktree, ["rev-parse", "HEAD^{tree}"])).toBe(goodTree);
    expect(fs.existsSync(path.join(worktree, "new-bad.txt"))).toBe(false);
    expect(fs.existsSync(path.join(worktree, "new-name.txt"))).toBe(false);
    expect(fs.existsSync(path.join(worktree, "old-name.txt"))).toBe(true);
    expect(fs.existsSync(path.join(worktree, "to-delete-in-bad.txt"))).toBe(true);
    expect(result.scopeLabel.codeTree).toBe("auto_forward_revert");
    expect(result.scopeLabel.manualIncidentRequired).toContain("business_dml");
    expect(cli.mock.calls[0][0]).toContain("--apply-reason");
  });

  it("keeps auto POST_RELEASE_HEALTH_CHECK and one-click rollback disabled until V1", async () => {
    await expect(triggerAutoPostReleaseHealthCheck()).rejects.toBeInstanceOf(RollbackError);
    await expect(triggerOneClickRollback()).rejects.toThrow(/V1/i);
  });
});
