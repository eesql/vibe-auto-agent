import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  executeOneClickRollback,
  HONEST_ROLLBACK_SCOPE_LABEL,
  RollbackError,
} from "../../src/spark/rollback.js";

const tempDirs: string[] = [];

function createRollbackWorktree(): {
  worktreeDir: string;
  goodCommitId: string;
  badCommitId: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-rb-v1-"));
  tempDirs.push(root);
  const remoteDir = path.join(root, "miaoda.git");
  const worktreeDir = path.join(root, "worktree");

  execFileSync("git", ["init", "--bare", remoteDir], { stdio: "ignore" });
  execFileSync("git", ["init", worktreeDir], { stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: worktreeDir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Test User"], {
    cwd: worktreeDir,
    stdio: "ignore",
  });
  execFileSync("git", ["checkout", "-b", "sprint/default"], {
    cwd: worktreeDir,
    stdio: "ignore",
  });
  execFileSync("git", ["remote", "add", "miaoda", remoteDir], {
    cwd: worktreeDir,
    stdio: "ignore",
  });

  fs.writeFileSync(path.join(worktreeDir, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "."], { cwd: worktreeDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "v1 good"], {
    cwd: worktreeDir,
    stdio: "ignore",
  });
  const goodCommitId = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: worktreeDir,
    encoding: "utf8",
  }).trim();

  fs.writeFileSync(path.join(worktreeDir, "app.ts"), "export const v = 2;\n");
  fs.writeFileSync(path.join(worktreeDir, "bug.ts"), "throw new Error('boom');\n");
  execFileSync("git", ["add", "."], { cwd: worktreeDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "v2 bad"], {
    cwd: worktreeDir,
    stdio: "ignore",
  });
  const badCommitId = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: worktreeDir,
    encoding: "utf8",
  }).trim();

  execFileSync("git", ["push", "miaoda", "sprint/default"], {
    cwd: worktreeDir,
    stdio: "ignore",
  });

  return { worktreeDir, goodCommitId, badCommitId };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("V1 One-Click Forward-Revert Rollback", () => {
  it("refuses execution in mvp release profile", async () => {
    const runCli = vi.fn();
    await expect(
      executeOneClickRollback(
        {
          releaseProfile: "mvp",
          taskId: "t_rb_mvp",
          appId: "app_17hdrw4phtb",
          appType: "full_stack",
          worktreeDir: "/tmp/nope",
          failedReleaseId: "rel_bad",
          ericOpenId: "ou_eric",
          rollbackApprovalToken: {
            tokenId: "tok_1",
            taskId: "t_rb_mvp",
            gate: "G4",
            approverOpenId: "ou_eric",
            intentHash: "hash_1",
            issuedAtMs: 1000,
            expiresAtMs: 60_000,
          },
        },
        { runCli, nowMs: () => 2000 },
      ),
    ).rejects.toMatchObject({ code: "FEATURE_DISABLED_UNTIL_V1" } satisfies Partial<RollbackError>);
    expect(runCli).not.toHaveBeenCalled();
  });

  it("rejects non-Eric, expired, consumed, or mismatched intentHash tokens with zero side effects", async () => {
    const runCli = vi.fn();
    const base = {
      releaseProfile: "v1" as const,
      taskId: "t_rb_guard",
      appId: "app_17hdrw4phtb",
      appType: "full_stack" as const,
      worktreeDir: "/tmp/nope",
      failedReleaseId: "rel_bad",
      ericOpenId: "ou_eric",
      expectedIntentHash: "hash_expected",
    };

    const badTokens = [
      {
        tokenId: "t1",
        taskId: "t_rb_guard",
        gate: "G4" as const,
        approverOpenId: "ou_other",
        intentHash: "hash_expected",
        issuedAtMs: 1000,
        expiresAtMs: 60_000,
      },
      {
        tokenId: "t2",
        taskId: "t_rb_guard",
        gate: "G4" as const,
        approverOpenId: "ou_eric",
        intentHash: "hash_expected",
        issuedAtMs: 1000,
        expiresAtMs: 1500,
      },
      {
        tokenId: "t3",
        taskId: "t_rb_guard",
        gate: "G4" as const,
        approverOpenId: "ou_eric",
        intentHash: "hash_expected",
        issuedAtMs: 1000,
        expiresAtMs: 60_000,
        consumedAtMs: 1200,
      },
      {
        tokenId: "t4",
        taskId: "t_rb_guard",
        gate: "G4" as const,
        approverOpenId: "ou_eric",
        intentHash: "hash_wrong",
        issuedAtMs: 1000,
        expiresAtMs: 60_000,
      },
    ];

    for (const token of badTokens) {
      await expect(
        executeOneClickRollback(
          { ...base, rollbackApprovalToken: token },
          { runCli, nowMs: () => 2000 },
        ),
      ).rejects.toMatchObject({ code: "INVALID_ROLLBACK_APPROVAL" });
    }
    expect(runCli).not.toHaveBeenCalled();
  });

  it("resolves previous finished release and executes forward-revert with 15m re-check window", async () => {
    const { worktreeDir, goodCommitId } = createRollbackWorktree();
    const runCli = vi.fn().mockImplementation(async (args: string[]) => {
      if (args.includes("+release-list")) {
        return {
          ok: true,
          data: {
            items: [
              { release_id: "rel_bad", status: "finished" },
              { release_id: "rel_good", status: "finished" },
            ],
          },
        };
      }
      if (args.includes("+release-create")) {
        return { ok: true, data: { release_id: "rel_revert_1" } };
      }
      if (args.includes("+release-get")) {
        const rid = args[args.indexOf("--release-id") + 1];
        if (rid === "rel_good") {
          return {
            ok: true,
            data: { release: { release_id: "rel_good", commit_id: goodCommitId, status: "finished" } },
          };
        }
        return {
          ok: true,
          data: { release: { release_id: rid, status: "finished" } },
        };
      }
      throw new Error(`Unexpected CLI args: ${args.join(" ")}`);
    });

    const result = await executeOneClickRollback(
      {
        releaseProfile: "v1",
        taskId: "t_rb_ok",
        appId: "app_17hdrw4phtb",
        appType: "full_stack",
        worktreeDir,
        failedReleaseId: "rel_bad",
        ericOpenId: "ou_eric",
        expectedIntentHash: "hash_rb_ok",
        rollbackApprovalToken: {
          tokenId: "tok_rb_ok",
          taskId: "t_rb_ok",
          gate: "G4",
          approverOpenId: "ou_eric",
          intentHash: "hash_rb_ok",
          issuedAtMs: 1000,
          expiresAtMs: 60_000,
        },
      },
      { runCli, nowMs: () => 2000 },
    );

    expect(result.rehearsalOnly).toBe(false);
    expect(result.targetCommitId).toBe(goodCommitId);
    expect(result.lastGoodReleaseId).toBe("rel_good");
    expect(result.postRevertCanaryWindowsMinutes).toEqual([5, 15]);
    expect(result.scopeLabel).toEqual(HONEST_ROLLBACK_SCOPE_LABEL);
    expect(fs.existsSync(path.join(worktreeDir, "bug.ts"))).toBe(false);
    expect(fs.readFileSync(path.join(worktreeDir, "app.ts"), "utf8")).toBe(
      "export const v = 1;\n",
    );
  });
});
