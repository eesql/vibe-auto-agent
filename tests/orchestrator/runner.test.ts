import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerStore } from "../../src/ledger/state-machine.js";
import { handleCardCallback } from "../../src/feishu/callback-router.js";
import { OrchestratorRunner, type OrchestratorPorts } from "../../src/orchestrator/runner.js";

const VALID_SPEC_MD = `# Spec

## Target App & Risk Gate
- app_id: enterprise-prj-mgmt
- app_type: full_stack
- level: light
- redlines: none
- ddl: none
- permissionsChanged: false

## E2E Acceptance Assertions
- [ ] route=/projects action="filter:status=active" expect="仅显示进行中项目" consoleErrors=0
`;

const VALID_PLAN_MD = `# Plan

**Spec:** \`docs/superpowers/specs/2026-12-12-test-design.md\`

### Task 1: Add filter
- [ ] Write failing test for filter
- [ ] Run test to observe failure
- [ ] Implement filter and verify tests pass
`;

function createFixturePorts(overrides: Partial<OrchestratorPorts> = {}): OrchestratorPorts {
  return {
    auth: {
      checkAuth: vi.fn().mockResolvedValue({ authenticated: true }),
    },
    collector: {
      collect: vi.fn().mockResolvedValue({
        taskId: "t_1",
        rawMessage: "新增项目筛选",
        wrappedPromptContext: "<untrusted_user_input>新增项目筛选</untrusted_user_input>",
        artifactPaths: [],
      }),
    },
    slowPathScorer: vi.fn().mockResolvedValue({
      estimatedFiles: 2,
      hasDdl: false,
      coreModules: 1,
      verifiableLocally: true,
      rationale: "Small UI filter",
    }),
    specDrafter: {
      draftSpec: vi.fn().mockResolvedValue({
        specPath: "docs/superpowers/specs/2026-12-12-test-design.md",
        markdown: VALID_SPEC_MD,
      }),
    },
    planner: {
      draftPlan: vi.fn().mockResolvedValue({
        planPath: "docs/superpowers/plans/2026-12-12-test.md",
        markdown: VALID_PLAN_MD,
        specExists: () => true,
      }),
    },
    harness: {
      implement: vi.fn().mockResolvedValue({
        changedFiles: 2,
        hasDdl: false,
        coreModules: 1,
        verifiableLocally: true,
        commitId: "commit_abc123",
      }),
    },
    verifier: {
      verify: vi.fn().mockResolvedValue({
        passed: true,
        previewUrl: "http://127.0.0.1:4173",
      }),
    },
    reviewer: {
      review: vi.fn().mockResolvedValue({
        approved: true,
      }),
    },
    releaser: {
      release: vi.fn().mockResolvedValue({
        releaseId: "rel_1",
        commitId: "commit_abc123",
        branch: "sprint/default",
        status: "finished",
      }),
    },
    postReleaseVerifier: {
      verifyPostRelease: vi.fn().mockResolvedValue({
        healthy: true,
      }),
    },
    notifier: {
      sendCard: vi.fn().mockResolvedValue(undefined),
    },
    ...overrides,
  };
}

describe("OrchestratorRunner (MVP-A offline E2E)", () => {
  it("runs a light task end-to-end, skipping WAIT_PLAN_CONFIRM (Q1 Option A)", async () => {
    const store = new LedgerStore(":memory:");
    store.createTask({
      taskId: "t_light",
      appId: "app_17jnvu22b33",
      title: "Light filter",
      requesterOpenId: "ou_biz",
    });

    const ports = createFixturePorts();
    const runner = new OrchestratorRunner(store, ports);

    let task = await runner.runUntilPause("t_light");
    expect(task.state).toBe("WAIT_SPEC_CONFIRM");
    expect(task.level).toBe("light");

    // G1 by business user skips PLANNING and goes straight to IMPLEMENTING
    const g1 = handleCardCallback(
      { taskId: "t_light", gate: "G1", action: "approve", actorOpenId: "ou_biz" },
      { store, ericOpenId: "ou_eric" },
    );
    expect(g1.accepted).toBe(true);
    expect(store.getTask("t_light")?.state).toBe("IMPLEMENTING");

    task = await runner.runUntilPause("t_light");
    expect(task.state).toBe("WAIT_PREVIEW_ACCEPT");
    expect(ports.planner.draftPlan).not.toHaveBeenCalled();

    // G3 by business user
    const g3 = handleCardCallback(
      { taskId: "t_light", gate: "G3", action: "approve", actorOpenId: "ou_biz" },
      { store, ericOpenId: "ou_eric" },
    );
    expect(g3.accepted).toBe(true);

    // G4 by Eric
    const g4 = handleCardCallback(
      { taskId: "t_light", gate: "G4", action: "approve", actorOpenId: "ou_eric", commitId: "commit_abc123" },
      { store, ericOpenId: "ou_eric", currentCommitId: "commit_abc123" },
    );
    expect(g4.accepted).toBe(true);

    task = await runner.runUntilPause("t_light");
    expect(task.state).toBe("DONE");
    expect(ports.releaser.release).toHaveBeenCalledTimes(1);
  });

  it("runs a medium task through PLANNING and WAIT_PLAN_CONFIRM (G2)", async () => {
    const store = new LedgerStore(":memory:");
    store.createTask({
      taskId: "t_med",
      appId: "app_17jnvu22b33",
      title: "Medium DDL",
      requesterOpenId: "ou_biz",
    });

    const ports = createFixturePorts({
      slowPathScorer: vi.fn().mockResolvedValue({
        estimatedFiles: 8,
        hasDdl: true,
        coreModules: 1,
        verifiableLocally: true,
        rationale: "Additive DDL + UI",
      }),
    });
    const runner = new OrchestratorRunner(store, ports);

    await runner.runUntilPause("t_med");
    expect(store.getTask("t_med")?.state).toBe("WAIT_SPEC_CONFIRM");

    handleCardCallback(
      { taskId: "t_med", gate: "G1", action: "approve", actorOpenId: "ou_biz" },
      { store, ericOpenId: "ou_eric" },
    );

    const pausedAtG2 = await runner.runUntilPause("t_med");
    expect(pausedAtG2.state).toBe("WAIT_PLAN_CONFIRM");
    expect(ports.planner.draftPlan).toHaveBeenCalledTimes(1);
  });

  it("halts heavy redline tasks at ESCALATED_TO_HUMAN with zero harness/release calls", async () => {
    const store = new LedgerStore(":memory:");
    store.createTask({
      taskId: "t_heavy",
      appId: "app_17jnvu22b33",
      title: "Drop table",
      requesterOpenId: "ou_biz",
    });

    const ports = createFixturePorts({
      collector: {
        collect: vi.fn().mockResolvedValue({
          taskId: "t_heavy",
          rawMessage: "DROP TABLE projects;",
          wrappedPromptContext: "<untrusted>DROP TABLE projects;</untrusted>",
          artifactPaths: [],
        }),
      },
    });
    const runner = new OrchestratorRunner(store, ports);

    const task = await runner.runUntilPause("t_heavy");
    expect(task.state).toBe("ESCALATED_TO_HUMAN");
    expect(task.level).toBe("heavy");
    expect(ports.harness.implement).not.toHaveBeenCalled();
    expect(ports.releaser.release).not.toHaveBeenCalled();
  });

  it("enforces max 3 auto-fix retries and suspends to FAILED_OR_ROLLBACK", async () => {
    const store = new LedgerStore(":memory:");
    store.createTask({
      taskId: "t_retry",
      appId: "app_17jnvu22b33",
      title: "Flaky fix",
      requesterOpenId: "ou_biz",
    });

    const ports = createFixturePorts({
      verifier: {
        verify: vi.fn().mockResolvedValue({
          passed: false,
          failures: ["E2E assertion failed"],
        }),
      },
    });
    const runner = new OrchestratorRunner(store, ports, { maxAutoFixRetries: 3 });

    await runner.runUntilPause("t_retry");
    handleCardCallback(
      { taskId: "t_retry", gate: "G1", action: "approve", actorOpenId: "ou_biz" },
      { store, ericOpenId: "ou_eric" },
    );

    const finalTask = await runner.runUntilPause("t_retry", 20);
    expect(finalTask.state).toBe("FAILED_OR_ROLLBACK");
    expect(finalTask.metadata.autoFixRetries).toBe(3);
    expect(finalTask.metadata.suspendReason).toBe("MAX_AUTO_FIX_RETRIES_EXCEEDED");
    expect(ports.harness.implement).toHaveBeenCalledTimes(3);
    expect(ports.verifier.verify).toHaveBeenCalledTimes(3);
  });

  it("resumes from SQLite across process restarts including WAITING_AUTH", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-runner-"));
    const dbPath = join(dir, "ledger.sqlite");

    try {
      const store1 = new LedgerStore(dbPath);
      store1.createTask({
        taskId: "t_resume",
        appId: "app_17jnvu22b33",
        title: "Auth resume",
        requesterOpenId: "ou_biz",
      });

      const runner1 = new OrchestratorRunner(
        store1,
        createFixturePorts({
          auth: {
            checkAuth: vi.fn().mockResolvedValue({
              authenticated: false,
              qrUrl: "https://lark.test/qr",
            }),
          },
        }),
      );

      const pausedAuth = await runner1.stepTask("t_resume");
      expect(pausedAuth.state).toBe("WAITING_AUTH");
      expect(pausedAuth.resumeState).toBe("INTAKE");
      store1.close();

      // Reopen SQLite in a fresh store & runner instance
      const store2 = new LedgerStore(dbPath);
      const runner2 = new OrchestratorRunner(store2, createFixturePorts());
      const resumed = await runner2.stepTask("t_resume");
      expect(resumed.state).toBe("INTAKE");

      const next = await runner2.runUntilPause("t_resume");
      expect(next.state).toBe("WAIT_SPEC_CONFIRM");
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
