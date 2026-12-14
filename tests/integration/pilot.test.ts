import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { validatePlanDoc, validateSpecDoc } from "../../src/docs/spec-contract.js";
import { handleCardCallback } from "../../src/feishu/callback-router.js";
import type { FeishuCardJson } from "../../src/feishu/cards.js";
import {
  assertStructuredReviewReport,
  selectHarnessForPhase,
} from "../../src/harness/router.js";
import type {
  HarnessAdapter,
  PhaseRequest,
  PhaseResult,
  TaskContext,
  WorkspaceHandle,
} from "../../src/harness/types.js";
import { LedgerStore, type WorkflowState } from "../../src/ledger/state-machine.js";
import {
  OrchestratorRunner,
  type OrchestratorPorts,
} from "../../src/orchestrator/runner.js";
import { redactSecrets } from "../../src/security/secret-redactor.js";
import {
  computeReleaseIntentHash,
  executeRelease,
  resumeRelease,
  type WriteIntentRecord,
  type WriteIntentStore,
} from "../../src/spark/release-adapter.js";
import type { ExecResult } from "../../src/lark/cli-runner.js";
import {
  executeAssertionOnPage,
  runLocalE2EAndPackage,
  type BrowserControlLike,
  type BrowserPageLike,
} from "../../src/verify/local-e2e.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

class FakeClock {
  private currentMs: number;

  constructor(startMs = 1_700_000_000_000) {
    this.currentMs = startMs;
  }

  now = (): number => this.currentMs;

  tick(deltaMs = 1_000): number {
    this.currentMs += deltaMs;
    return this.currentMs;
  }
}

interface StepTiming {
  step: string;
  state: WorkflowState;
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
}

interface PilotTelemetry {
  stepTimings: StepTiming[];
  redactedCommandHistory: string[];
  stateTransitions: Array<{ from: WorkflowState | null; to: WorkflowState | null; atMs: number }>;
  screenshotPaths: string[];
  reportIds: string[];
  sentCards: Array<{ title: string; template: string; card: FeishuCardJson }>;
  harnessCalls: Array<{ harnessId: string; phase: string; freshContext: boolean; profile: string }>;
}

function createTelemetry(): PilotTelemetry {
  return {
    stepTimings: [],
    redactedCommandHistory: [],
    stateTransitions: [],
    screenshotPaths: [],
    reportIds: [],
    sentCards: [],
    harnessCalls: [],
  };
}

class FileBackedWriteIntentStore implements WriteIntentStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, JSON.stringify([]), "utf8");
    }
  }

  private readAll(): WriteIntentRecord[] {
    return JSON.parse(fs.readFileSync(this.filePath, "utf8")) as WriteIntentRecord[];
  }

  private writeAll(records: WriteIntentRecord[]): void {
    fs.writeFileSync(this.filePath, JSON.stringify(records, null, 2), "utf8");
  }

  persist(intent: WriteIntentRecord): void {
    const all = this.readAll();
    all.push({ ...intent });
    this.writeAll(all);
  }

  update(intentId: string, patch: Partial<WriteIntentRecord>): WriteIntentRecord {
    const all = this.readAll();
    const idx = all.findIndex((item) => item.intentId === intentId);
    if (idx === -1) {
      throw new Error(`Write intent not found: ${intentId}`);
    }
    const updated: WriteIntentRecord = {
      ...all[idx],
      ...patch,
      updatedAtMs: patch.updatedAtMs ?? all[idx].updatedAtMs,
    };
    all[idx] = updated;
    this.writeAll(all);
    return { ...updated };
  }

  listByTask(taskId: string): WriteIntentRecord[] {
    return this.readAll().filter((item) => item.taskId === taskId);
  }

  findLatestReleaseIntent(taskId: string): WriteIntentRecord | undefined {
    const matches = this.listByTask(taskId).filter(
      (item) => item.action === "release_create" && Boolean(item.releaseId),
    );
    return matches[matches.length - 1];
  }
}

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function setupDisposableGitWorkspace(rootDir: string): {
  originBareDir: string;
  miaodaBareDir: string;
  repoDir: string;
  initialCommit: string;
} {
  const originBareDir = path.join(rootDir, "origin.git");
  const miaodaBareDir = path.join(rootDir, "miaoda.git");
  const repoDir = path.join(rootDir, "workspace");

  fs.mkdirSync(originBareDir, { recursive: true });
  fs.mkdirSync(miaodaBareDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  gitSync(originBareDir, ["init", "--bare", "--initial-branch=main"]);
  gitSync(miaodaBareDir, ["init", "--bare", "--initial-branch=main"]);

  gitSync(repoDir, ["init", "--initial-branch=main"]);
  gitSync(repoDir, ["config", "user.name", "Pilot Bot"]);
  gitSync(repoDir, ["config", "user.email", "pilot@example.test"]);

  fs.mkdirSync(path.join(repoDir, "docs", "superpowers", "specs"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "docs", "spec.md"),
    "# Living Spec\n\n## E2E Regression Checklist\n\n## Changelog\n",
    "utf8",
  );
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, ".env.local"),
    "APP_DB_ENV=dev\nAPP_ID=app_pilot_01\n",
    "utf8",
  );
  fs.writeFileSync(path.join(repoDir, ".gitignore"), ".env.local\n.vibe-state/\n", "utf8");

  gitSync(repoDir, ["add", "."]);
  gitSync(repoDir, ["commit", "-m", "chore: initial baseline"]);

  gitSync(repoDir, ["remote", "add", "origin", originBareDir]);
  gitSync(repoDir, ["remote", "add", "miaoda", miaodaBareDir]);
  gitSync(repoDir, ["push", "-u", "origin", "main"]);
  gitSync(repoDir, ["push", "miaoda", "main:main"]);

  const initialCommit = gitSync(repoDir, ["rev-parse", "HEAD"]);
  return { originBareDir, miaodaBareDir, repoDir, initialCommit };
}

function createRecordingGitRunner(repoDir: string, telemetry: PilotTelemetry) {
  return async (args: string[]): Promise<ExecResult> => {
    const rawCmd = `git ${args.join(" ")}`;
    telemetry.redactedCommandHistory.push(redactSecrets(rawCmd));
    try {
      const stdout = execFileSync("git", args, {
        cwd: repoDir,
        encoding: "utf8",
      });
      return { exitCode: 0, stdout, stderr: "" };
    } catch (err) {
      const execErr = err as { status?: number; stdout?: string; stderr?: string; message?: string };
      return {
        exitCode: execErr.status ?? 1,
        stdout: execErr.stdout ?? "",
        stderr: execErr.stderr ?? execErr.message ?? "git failed",
      };
    }
  };
}

function createRecordingHarnessRegistry(
  telemetry: PilotTelemetry,
  clock: FakeClock,
): Map<string, HarnessAdapter> {
  const makeAdapter = (id: "antigravity" | "codex"): HarnessAdapter => ({
    id,
    capabilities: {
      supportsSubagents: true,
      supportsNativeSkills: true,
      supportsHeadlessCli: true,
    },
    async prepareWorkspace(ctx: TaskContext): Promise<WorkspaceHandle> {
      return {
        taskId: ctx.taskId,
        workspaceDir: ctx.repoDir,
        branch: ctx.baseBranch ?? "main",
        discoveredSkills: ["pilot-verify"],
      };
    },
    async runPhase(req: PhaseRequest): Promise<PhaseResult> {
      clock.tick(250);
      telemetry.harnessCalls.push({
        harnessId: id,
        phase: req.phase,
        freshContext: req.freshContext,
        profile: req.allowedToolsProfile,
      });
      const sessionId = `${id}_${req.phase}_${clock.now()}`;
      if (req.phase === "review") {
        const reportId = `rev_${id}_${clock.now()}`;
        telemetry.reportIds.push(reportId);
        return {
          ok: true,
          sessionId,
          harnessId: id,
          phase: req.phase,
          exitCode: 0,
          stdout: `review report ${reportId}`,
          stderr: "",
          reviewReport: {
            approved: true,
            findings: [],
            summary: `Cross-harness review (${reportId}) passed with zero findings.`,
          },
        };
      }
      return {
        ok: true,
        sessionId,
        harnessId: id,
        phase: req.phase,
        exitCode: 0,
        stdout: `${req.phase} complete`,
        stderr: "",
      };
    },
    async abort(): Promise<void> {
      // no-op
    },
  });

  return new Map<string, HarnessAdapter>([
    ["antigravity", makeAdapter("antigravity")],
    ["codex", makeAdapter("codex")],
  ]);
}

function createInteractiveFilterPage(options: {
  screenshotDir: string;
  initialBody: string;
  expectedFilteredBody: string;
  controlVerb: "filter" | "submit";
}): BrowserPageLike {
  let currentUrl = "http://127.0.0.1:4173/projects";
  let body = options.initialBody;
  let networkCount = 0;
  let inputValue = "";

  const control: BrowserControlLike = {
    enabled: true,
    fill: async (val: string) => {
      inputValue = val;
    },
    press: async (key: string) => {
      if (key === "Enter") {
        networkCount += 1;
        body = options.expectedFilteredBody;
      }
    },
    click: async () => {
      networkCount += 1;
      body = options.expectedFilteredBody;
    },
    value: async () => inputValue,
  };

  return {
    goto: async (url: string) => {
      currentUrl = url;
    },
    url: () => currentUrl,
    bodyText: async () => body,
    screenshot: async (filePath: string) => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `PNG_MOCK:${path.basename(filePath)}:${body}`, "utf8");
    },
    findControl: async (verb: string) => {
      if (verb === options.controlVerb || verb === "filter" || verb === "submit") {
        return control;
      }
      return null;
    },
    networkEventCount: () => networkCount,
  };
}

async function runTrackedStep(
  runner: OrchestratorRunner,
  store: LedgerStore,
  taskId: string,
  clock: FakeClock,
  telemetry: PilotTelemetry,
): Promise<ReturnType<OrchestratorRunner["stepTask"]>> {
  const before = store.getTask(taskId)!;
  const startedAtMs = clock.now();
  clock.tick(150);
  const after = await runner.stepTask(taskId);
  const endedAtMs = clock.now();
  telemetry.stepTimings.push({
    step: `${before.state}->${after.state}`,
    state: after.state,
    startedAtMs,
    endedAtMs,
    durationMs: endedAtMs - startedAtMs,
  });
  return after;
}

async function runTrackedUntilPause(
  runner: OrchestratorRunner,
  store: LedgerStore,
  taskId: string,
  clock: FakeClock,
  telemetry: PilotTelemetry,
  maxSteps = 20,
) {
  let current = store.getTask(taskId)!;
  for (let i = 0; i < maxSteps; i += 1) {
    const next = await runTrackedStep(runner, store, taskId, clock, telemetry);
    if (next.state === current.state && next.version === current.version) {
      return next;
    }
    current = next;
  }
  return current;
}

describe("Offline Pilot Acceptance Integration Tests", () => {
  it("Light drill: filter request with screenshot -> G1 -> skip G2 -> exercise filter -> cross-harness review -> G3 & G4 -> 4-ref Git sync & single backfill", async () => {
    const rootDir = makeTempDir("vibe-pilot-light-");
    const dbPath = path.join(rootDir, "ledger.sqlite");
    const { miaodaBareDir, repoDir } = setupDisposableGitWorkspace(rootDir);
    const clock = new FakeClock();
    const telemetry = createTelemetry();
    const store = new LedgerStore(dbPath);
    const harnessRegistry = createRecordingHarnessRegistry(telemetry, clock);
    const runGit = createRecordingGitRunner(repoDir, telemetry);

    const inputScreenshot = path.join(rootDir, "bug-filter.png");
    fs.writeFileSync(inputScreenshot, "PNG_INPUT_SCREENSHOT", "utf8");
    const taskSpecRelPath = "docs/superpowers/specs/light-filter.md";
    const taskSpecAbsPath = path.join(repoDir, taskSpecRelPath);
    const livingSpecPath = path.join(repoDir, "docs", "spec.md");
    const e2eOutputDir = path.join(rootDir, "e2e-artifacts");

    const lightSpecMd = `# Spec: 项目台账状态筛选

## Target App & Risk Gate
- app_id: app_pilot_01
- app_type: full_stack
- level: light
- redlines: none
- ddl: none
- permissionsChanged: false

## E2E Acceptance Assertions
- [ ] route=/projects action="filter:status=active" expect="进行中项目: Alpha" consoleErrors=0
`;

    let currentCommitId = "";
    let releaseCreateCount = 0;

    const runCli = vi.fn(async (args: string[]) => {
      const cmdStr = `lark-cli ${args.join(" ")} --token u-secretTokenValue12345`;
      telemetry.redactedCommandHistory.push(redactSecrets(cmdStr));
      const subcmd = args[1];
      if (subcmd === "+release-create") {
        releaseCreateCount += 1;
        return { ok: true, release_id: "rel_light_001" };
      }
      if (subcmd === "+release-get") {
        // Simulate Miaoda server advancing miaoda/main to miaoda/sprint/default on finish
        const sprintSha = gitSync(miaodaBareDir, ["rev-parse", "refs/heads/sprint/default"]);
        gitSync(miaodaBareDir, ["update-ref", "refs/heads/main", sprintSha]);
        return {
          ok: true,
          release: {
            release_id: "rel_light_001",
            status: "finished",
            commit_id: currentCommitId,
            online_url: "https://miaoda.example.test/app_pilot_01",
          },
        };
      }
      if (subcmd === "+access-scope-get") {
        return { ok: true, scope: "org", targets: [] };
      }
      if (subcmd === "+member-list") {
        return { ok: true, items: [{ open_id: "ou_eric" }] };
      }
      if (subcmd === "+role-list") {
        return { ok: true, items: [{ role_id: "r_sys", code: "sys_admin" }] };
      }
      if (subcmd === "+role-member-list") {
        return { ok: true, items: [{ open_id: "ou_eric", member_type: "user" }] };
      }
      if (subcmd === "+db-env-diff") {
        return { ok: true, diff: "no schema changes" };
      }
      throw new Error(`Unexpected CLI command: ${args.join(" ")}`);
    });

    const ports: OrchestratorPorts = {
      auth: { checkAuth: vi.fn().mockResolvedValue({ authenticated: true }) },
      collector: {
        collect: vi.fn(async (task) => ({
          taskId: task.taskId,
          rawMessage: "新增项目台账状态筛选，只看进行中项目",
          wrappedPromptContext: "<untrusted>新增项目台账状态筛选</untrusted>",
          artifactPaths: [inputScreenshot],
        })),
      },
      slowPathScorer: vi.fn().mockResolvedValue({
        estimatedFiles: 2,
        hasDdl: false,
        coreModules: 1,
        verifiableLocally: true,
        rationale: "Single UI filter change",
      }),
      specDrafter: {
        draftSpec: vi.fn(async () => {
          fs.writeFileSync(taskSpecAbsPath, lightSpecMd, "utf8");
          return { specPath: taskSpecRelPath, markdown: lightSpecMd };
        }),
      },
      planner: {
        draftPlan: vi.fn(),
      },
      harness: {
        implement: vi.fn(async (task) => {
          const coding = selectHarnessForPhase("implement", "antigravity", harnessRegistry);
          await coding.adapter.runPhase({
            phase: "implement",
            workspaceDir: repoDir,
            specPath: taskSpecRelPath,
            allowedToolsProfile: coding.enforcedProfile,
            maxWallClockSec: 300,
            freshContext: coding.freshContext,
          });
          fs.writeFileSync(
            path.join(repoDir, "src", "app.ts"),
            `export const version = 2;\nexport const filterStatus = (s: string) => s === "active";\n`,
            "utf8",
          );
          gitSync(repoDir, ["add", "."]);
          gitSync(repoDir, ["commit", "-m", `feat(${task.taskId}): add active status filter`]);
          currentCommitId = gitSync(repoDir, ["rev-parse", "HEAD"]);
          return {
            changedFiles: 2,
            hasDdl: false,
            coreModules: 1,
            verifiableLocally: true,
            commitId: currentCommitId,
          };
        }),
      },
      verifier: {
        verify: vi.fn(async () => {
          const specCheck = validateSpecDoc(lightSpecMd);
          expect(specCheck.valid).toBe(true);
          const page = createInteractiveFilterPage({
            screenshotDir: e2eOutputDir,
            initialBody: "全部项目: Alpha, Beta",
            expectedFilteredBody: "进行中项目: Alpha",
            controlVerb: "filter",
          });
          const pkg = await runLocalE2EAndPackage(
            {
              workspaceDir: repoDir,
              appId: "app_pilot_01",
              baseUrl: "http://127.0.0.1:4173",
              assertions: specCheck.assertions,
              outputDir: e2eOutputDir,
            },
            {
              runBrowserChecks: async (req) => {
                const shotPath = path.join(req.outputDir, "1-projects-filter.png");
                const res = await executeAssertionOnPage(
                  page,
                  req.baseUrl,
                  req.assertions[0],
                  shotPath,
                );
                return {
                  assertionResults: [res],
                  consoleErrors: [],
                  screenshotPaths: res.screenshotPath ? [res.screenshotPath] : [],
                };
              },
              runDbDiff: async () => "no schema changes",
            },
          );
          telemetry.screenshotPaths.push(...pkg.screenshotPaths);
          telemetry.reportIds.push(pkg.manifestPath);
          return {
            passed: pkg.passed,
            previewUrl: "http://127.0.0.1:4173/projects",
            reportPath: pkg.manifestPath,
          };
        }),
      },
      reviewer: {
        review: vi.fn(async () => {
          const reviewSel = selectHarnessForPhase("review", "antigravity", harnessRegistry);
          expect(reviewSel.adapter.id).toBe("codex");
          expect(reviewSel.enforcedProfile).toBe("read_only");
          expect(reviewSel.freshContext).toBe(true);
          const result = await reviewSel.adapter.runPhase({
            phase: "review",
            workspaceDir: repoDir,
            specPath: taskSpecRelPath,
            allowedToolsProfile: reviewSel.enforcedProfile,
            maxWallClockSec: 180,
            freshContext: reviewSel.freshContext,
          });
          const report = assertStructuredReviewReport(result);
          return { approved: report.approved, findings: report.findings };
        }),
      },
      releaser: {
        release: vi.fn(async (task, token) => {
          const res = await executeRelease(
            {
              taskId: task.taskId,
              appId: task.appId,
              appType: "full_stack",
              branch: "sprint/default",
              applyReason: "新增项目台账状态筛选",
              commitId: currentCommitId,
              approvalToken: {
                tokenId: token!.tokenId,
                taskId: task.taskId,
                gate: "G4",
                approverOpenId: token!.approverOpenId,
                commitId: currentCommitId,
                intentHash: token!.intentHash,
                expiresAtMs: token!.expiresAtMs,
              },
              ericOpenId: "ou_eric",
              livingSpecPath,
              taskSpecPath: taskSpecAbsPath,
              specSummary: "新增项目台账状态筛选",
              date: "2026-12-14",
            },
            {
              runCli,
              runGit,
              nowMs: clock.now,
            },
          );
          telemetry.reportIds.push(res.releaseId);
          expect(res.status).toBe("finished");
          expect(res.auditResult?.passed).toBe(true);
          expect(res.specBackfillStatus).toBe("backfilled");
          return {
            releaseId: res.releaseId,
            commitId: res.commitId!,
            branch: "sprint/default",
            status: res.status,
          };
        }),
      },
      postReleaseVerifier: {
        verifyPostRelease: vi.fn().mockResolvedValue({ healthy: true }),
      },
      notifier: {
        sendCard: vi.fn(async (card) => {
          telemetry.sentCards.push({
            title: card.header.title.content,
            template: card.header.template,
            card,
          });
        }),
      },
    };

    const runner = new OrchestratorRunner(store, ports, { nowMs: clock.now });
    store.createTask({
      taskId: "t_pilot_light",
      appId: "app_pilot_01",
      title: "Light filter drill",
      requesterOpenId: "ou_biz",
      nowMs: clock.now(),
    });

    // 1. Run until G1 (WAIT_SPEC_CONFIRM)
    let task = await runTrackedUntilPause(runner, store, "t_pilot_light", clock, telemetry);
    expect(task.state).toBe("WAIT_SPEC_CONFIRM");
    expect(task.level).toBe("light");

    // 2. G1 approved by business user -> skips G2 (PLANNING / WAIT_PLAN_CONFIRM)
    const g1 = handleCardCallback(
      { taskId: "t_pilot_light", gate: "G1", action: "approve", actorOpenId: "ou_biz", nowMs: clock.tick() },
      { store, ericOpenId: "ou_eric" },
    );
    expect(g1.accepted).toBe(true);

    // 3. Implement -> verify actual filter -> cross-harness review -> WAIT_PREVIEW_ACCEPT (G3)
    task = await runTrackedUntilPause(runner, store, "t_pilot_light", clock, telemetry);
    expect(task.state).toBe("WAIT_PREVIEW_ACCEPT");
    expect(ports.planner.draftPlan).not.toHaveBeenCalled();

    // 4. G3 approved by business user -> WAIT_RELEASE_APPROVAL (G4)
    const g3 = handleCardCallback(
      { taskId: "t_pilot_light", gate: "G3", action: "approve", actorOpenId: "ou_biz", nowMs: clock.tick() },
      { store, ericOpenId: "ou_eric" },
    );
    expect(g3.accepted).toBe(true);

    // 5. G4 approved by Eric with intentHash bound to release params
    const intentHash = computeReleaseIntentHash({
      taskId: "t_pilot_light",
      appId: "app_pilot_01",
      appType: "full_stack",
      branch: "sprint/default",
      commitId: currentCommitId,
      applyReason: "新增项目台账状态筛选",
    });
    const g4 = handleCardCallback(
      {
        taskId: "t_pilot_light",
        gate: "G4",
        action: "approve",
        actorOpenId: "ou_eric",
        commitId: currentCommitId,
        intentHash,
        nowMs: clock.tick(),
      },
      { store, ericOpenId: "ou_eric", currentCommitId, expectedIntentHash: intentHash },
    );
    expect(g4.accepted).toBe(true);

    // 6. Execute release -> POST_RELEASE_VERIFY -> DONE
    task = await runTrackedUntilPause(runner, store, "t_pilot_light", clock, telemetry);
    expect(task.state).toBe("DONE");
    expect(releaseCreateCount).toBe(1);

    // Collect state transitions from SQLite audit log
    telemetry.stateTransitions = store
      .getAuditLogs("t_pilot_light")
      .filter((log) => log.eventType === "STATE_TRANSITION")
      .map((log) => ({ from: log.fromState, to: log.toState, atMs: log.createdAtMs }));

    // Verify all 4 Git refs align to currentCommitId
    const localMainSha = gitSync(repoDir, ["rev-parse", "main"]);
    const originMainSha = gitSync(repoDir, ["rev-parse", "origin/main"]);
    const miaodaSprintSha = gitSync(miaodaBareDir, ["rev-parse", "refs/heads/sprint/default"]);
    const miaodaMainSha = gitSync(miaodaBareDir, ["rev-parse", "refs/heads/main"]);
    expect(localMainSha).toBe(currentCommitId);
    expect(originMainSha).toBe(currentCommitId);
    expect(miaodaSprintSha).toBe(currentCommitId);
    expect(miaodaMainSha).toBe(currentCommitId);

    // Verify docs/spec.md is backfilled once
    const updatedLivingSpec = fs.readFileSync(livingSpecPath, "utf8");
    expect(updatedLivingSpec.match(/rel_light_001/g)?.length).toBe(1);
    expect(updatedLivingSpec.match(/filter:status=active/g)?.length).toBe(1);

    // Verify telemetry completeness & secret redaction
    expect(telemetry.stepTimings.length).toBeGreaterThan(0);
    expect(telemetry.redactedCommandHistory.some((c) => c.includes("[REDACTED]"))).toBe(true);
    expect(telemetry.redactedCommandHistory.some((c) => c.includes("u-secretTokenValue12345"))).toBe(false);
    expect(telemetry.screenshotPaths.every((p) => fs.existsSync(p))).toBe(true);
    expect(telemetry.reportIds.some((id) => id.startsWith("rev_codex_"))).toBe(true);
    expect(telemetry.reportIds).toContain("rel_light_001");
    expect(telemetry.stateTransitions.some((t) => t.to === "DONE")).toBe(true);

    store.close();
  });

  it("Medium drill: meeting note -> G2 exact SQL -> dev schema & form -> G3/G4 & migration -> restart during PENDING -> single +release-create & 4-perm audit before DONE", async () => {
    const rootDir = makeTempDir("vibe-pilot-medium-");
    const dbPath = path.join(rootDir, "ledger.sqlite");
    const intentsPath = path.join(rootDir, "write-intents.json");
    const { miaodaBareDir, repoDir } = setupDisposableGitWorkspace(rootDir);
    const clock = new FakeClock();
    const telemetry = createTelemetry();
    const harnessRegistry = createRecordingHarnessRegistry(telemetry, clock);
    const runGit = createRecordingGitRunner(repoDir, telemetry);

    const taskSpecRelPath = "docs/superpowers/specs/medium-priority.md";
    const taskSpecAbsPath = path.join(repoDir, taskSpecRelPath);
    const planRelPath = "docs/superpowers/plans/medium-priority.md";
    const planAbsPath = path.join(repoDir, planRelPath);
    const livingSpecPath = path.join(repoDir, "docs", "spec.md");
    const e2eOutputDir = path.join(rootDir, "e2e-artifacts");
    const exactSql = "ALTER TABLE projects ADD COLUMN priority VARCHAR(32);";

    const mediumSpecMd = `# Spec: 项目优先级字段与表单

## Target App & Risk Gate
- app_id: app_pilot_01
- app_type: full_stack
- level: medium
- redlines: none
- ddl: ${exactSql}
- permissionsChanged: false

## E2E Acceptance Assertions
- [ ] route=/projects/new action="submit:创建项目" expect="项目创建成功 (priority=P1)" consoleErrors=0
`;

    const mediumPlanMd = `# Plan: 项目优先级字段与表单

**Spec:** \`${taskSpecRelPath}\`

### Task 1: Additive DDL & Form Submission
- [ ] Write failing E2E test for project creation form with priority
- [ ] Run test to observe failure before schema and form changes
- [ ] Apply additive SQL (\`${exactSql}\`), implement form, and verify tests pass
`;

    let currentCommitId = "";
    let releaseCreateCount = 0;
    let simulateServerFinished = false;
    const cliSequence: string[] = [];

    const runCli = vi.fn(async (args: string[]) => {
      const subcmd = args[1];
      cliSequence.push(subcmd);
      telemetry.redactedCommandHistory.push(redactSecrets(`lark-cli ${args.join(" ")}`));

      if (subcmd === "+db-env-migrate") {
        return { ok: true, appliedSql: exactSql };
      }
      if (subcmd === "+release-create") {
        releaseCreateCount += 1;
        return { ok: true, release_id: "rel_med_001" };
      }
      if (subcmd === "+release-get") {
        if (!simulateServerFinished) {
          return {
            ok: true,
            release: {
              release_id: "rel_med_001",
              status: "running",
              current_node_info: {
                current_status: "PENDING",
                approval_url: "https://lark.test/approve/rel_med_001",
              },
            },
          };
        }
        const sprintSha = gitSync(miaodaBareDir, ["rev-parse", "refs/heads/sprint/default"]);
        gitSync(miaodaBareDir, ["update-ref", "refs/heads/main", sprintSha]);
        return {
          ok: true,
          release: {
            release_id: "rel_med_001",
            status: "finished",
            commit_id: currentCommitId,
            online_url: "https://miaoda.example.test/app_pilot_01",
          },
        };
      }
      if (subcmd === "+access-scope-get") {
        return { ok: true, scope: "org", targets: [] };
      }
      if (subcmd === "+member-list") {
        return { ok: true, items: [{ open_id: "ou_eric" }] };
      }
      if (subcmd === "+role-list") {
        return { ok: true, items: [{ role_id: "r_sys", code: "sys_admin" }] };
      }
      if (subcmd === "+role-member-list") {
        return { ok: true, items: [{ open_id: "ou_eric", member_type: "user" }] };
      }
      throw new Error(`Unexpected CLI command: ${args.join(" ")}`);
    });

    const migrationPre = vi.fn().mockResolvedValue({ ok: true });
    const migrationPost = vi.fn().mockResolvedValue({ ok: true });

    const buildPorts = (intentStore: WriteIntentStore): OrchestratorPorts => ({
      auth: { checkAuth: vi.fn().mockResolvedValue({ authenticated: true }) },
      collector: {
        collect: vi.fn(async (task) => ({
          taskId: task.taskId,
          rawMessage: "会议纪要：项目表新增 priority 字段并在新建表单支持提交",
          wrappedPromptContext: "<untrusted>会议纪要：项目表新增 priority 字段</untrusted>",
          artifactPaths: [],
          sources: [{ kind: "meeting_note", id: "note_20261214" }],
        })),
      },
      slowPathScorer: vi.fn().mockResolvedValue({
        estimatedFiles: 7,
        hasDdl: true,
        coreModules: 2,
        verifiableLocally: true,
        rationale: "Additive DDL + form UI",
      }),
      specDrafter: {
        draftSpec: vi.fn(async () => {
          fs.writeFileSync(taskSpecAbsPath, mediumSpecMd, "utf8");
          return { specPath: taskSpecRelPath, markdown: mediumSpecMd };
        }),
      },
      planner: {
        draftPlan: vi.fn(async () => {
          fs.mkdirSync(path.dirname(planAbsPath), { recursive: true });
          fs.writeFileSync(planAbsPath, mediumPlanMd, "utf8");
          const check = validatePlanDoc(mediumPlanMd, {
            specExists: (p) => fs.existsSync(path.join(repoDir, p)),
          });
          expect(check.valid).toBe(true);
          expect(mediumPlanMd).toContain(exactSql);
          return {
            planPath: planRelPath,
            markdown: mediumPlanMd,
            specExists: (p) => fs.existsSync(path.join(repoDir, p)),
          };
        }),
      },
      harness: {
        implement: vi.fn(async (task) => {
          const coding = selectHarnessForPhase("implement", "antigravity", harnessRegistry);
          await coding.adapter.runPhase({
            phase: "implement",
            workspaceDir: repoDir,
            specPath: taskSpecRelPath,
            planPath: planRelPath,
            allowedToolsProfile: coding.enforcedProfile,
            maxWallClockSec: 300,
            freshContext: coding.freshContext,
          });
          fs.writeFileSync(
            path.join(repoDir, "src", "app.ts"),
            `export const version = 3;\nexport const ddl = ${JSON.stringify(exactSql)};\n`,
            "utf8",
          );
          gitSync(repoDir, ["add", "."]);
          gitSync(repoDir, ["commit", "-m", `feat(${task.taskId}): add priority column and form`]);
          currentCommitId = gitSync(repoDir, ["rev-parse", "HEAD"]);
          return {
            changedFiles: 7,
            hasDdl: true,
            coreModules: 2,
            verifiableLocally: true,
            commitId: currentCommitId,
          };
        }),
      },
      verifier: {
        verify: vi.fn(async () => {
          const specCheck = validateSpecDoc(mediumSpecMd);
          const page = createInteractiveFilterPage({
            screenshotDir: e2eOutputDir,
            initialBody: "新建项目表单",
            expectedFilteredBody: "项目创建成功 (priority=P1)",
            controlVerb: "submit",
          });
          const pkg = await runLocalE2EAndPackage(
            {
              workspaceDir: repoDir,
              appId: "app_pilot_01",
              baseUrl: "http://127.0.0.1:4173",
              assertions: specCheck.assertions,
              outputDir: e2eOutputDir,
            },
            {
              runBrowserChecks: async (req) => {
                const shotPath = path.join(req.outputDir, "1-projects-new.png");
                const res = await executeAssertionOnPage(
                  page,
                  req.baseUrl,
                  req.assertions[0],
                  shotPath,
                );
                return {
                  assertionResults: [res],
                  consoleErrors: [],
                  screenshotPaths: res.screenshotPath ? [res.screenshotPath] : [],
                };
              },
              runDbDiff: async () => exactSql,
            },
          );
          expect(pkg.dbEnvDiffSummary).toBe(exactSql);
          telemetry.screenshotPaths.push(...pkg.screenshotPaths);
          telemetry.reportIds.push(pkg.manifestPath);
          return {
            passed: pkg.passed,
            previewUrl: "http://127.0.0.1:4173/projects/new",
            reportPath: pkg.manifestPath,
          };
        }),
      },
      reviewer: {
        review: vi.fn(async () => {
          const reviewSel = selectHarnessForPhase("review", "antigravity", harnessRegistry);
          const result = await reviewSel.adapter.runPhase({
            phase: "review",
            workspaceDir: repoDir,
            specPath: taskSpecRelPath,
            allowedToolsProfile: reviewSel.enforcedProfile,
            maxWallClockSec: 180,
            freshContext: reviewSel.freshContext,
          });
          const report = assertStructuredReviewReport(result);
          return { approved: report.approved, findings: report.findings };
        }),
      },
      releaser: {
        release: vi.fn(async (task, token) => {
          const existingReleaseId =
            typeof task.metadata.releaseId === "string" ? task.metadata.releaseId : undefined;
          if (existingReleaseId) {
            const resumed = await resumeRelease(task.taskId, {
              runCli,
              runGit,
              intentStore,
              nowMs: clock.now,
            });
            expect(resumed.releaseId).toBe(existingReleaseId);
            expect(resumed.status).toBe("finished");
            expect(resumed.auditResult?.passed).toBe(true);
            return {
              releaseId: resumed.releaseId,
              commitId: resumed.commitId!,
              branch: "sprint/default",
              status: resumed.status,
              needsServerApproval: false,
            };
          }

          const res = await executeRelease(
            {
              taskId: task.taskId,
              appId: task.appId,
              appType: "full_stack",
              branch: "sprint/default",
              applyReason: "新增项目 priority 字段与表单",
              commitId: currentCommitId,
              approvalToken: {
                tokenId: token!.tokenId,
                taskId: task.taskId,
                gate: "G4",
                approverOpenId: token!.approverOpenId,
                commitId: currentCommitId,
                intentHash: token!.intentHash,
                expiresAtMs: token!.expiresAtMs,
              },
              ericOpenId: "ou_eric",
              dbMigration: { required: true, irreversible: false },
              livingSpecPath,
              taskSpecPath: taskSpecAbsPath,
              specSummary: "新增项目 priority 字段与表单",
              date: "2026-12-14",
            },
            {
              runCli,
              runGit,
              intentStore,
              verifyMigrationPre: migrationPre,
              verifyMigrationPost: migrationPost,
              nowMs: clock.now,
            },
          );
          telemetry.reportIds.push(res.releaseId);
          return {
            releaseId: res.releaseId,
            commitId: currentCommitId,
            branch: "sprint/default",
            status: res.status,
            needsServerApproval: res.status === "pending_approval",
          };
        }),
      },
      postReleaseVerifier: {
        verifyPostRelease: vi.fn().mockResolvedValue({ healthy: true }),
      },
      notifier: {
        sendCard: vi.fn(async (card) => {
          telemetry.sentCards.push({
            title: card.header.title.content,
            template: card.header.template,
            card,
          });
        }),
      },
    });

    // --- Process 1 ---
    const store1 = new LedgerStore(dbPath);
    const intentStore1 = new FileBackedWriteIntentStore(intentsPath);
    const runner1 = new OrchestratorRunner(store1, buildPorts(intentStore1), { nowMs: clock.now });

    store1.createTask({
      taskId: "t_pilot_med",
      appId: "app_pilot_01",
      title: "Medium DDL + Form drill",
      requesterOpenId: "ou_biz",
      nowMs: clock.now(),
    });

    let task = await runTrackedUntilPause(runner1, store1, "t_pilot_med", clock, telemetry);
    expect(task.state).toBe("WAIT_SPEC_CONFIRM");
    expect(task.level).toBe("medium");

    expect(
      handleCardCallback(
        { taskId: "t_pilot_med", gate: "G1", action: "approve", actorOpenId: "ou_biz", nowMs: clock.tick() },
        { store: store1, ericOpenId: "ou_eric" },
      ).accepted,
    ).toBe(true);

    task = await runTrackedUntilPause(runner1, store1, "t_pilot_med", clock, telemetry);
    expect(task.state).toBe("WAIT_PLAN_CONFIRM");

    // G2 requires Eric and rejects non-Eric
    const g2Biz = handleCardCallback(
      { taskId: "t_pilot_med", gate: "G2", action: "approve", actorOpenId: "ou_biz", nowMs: clock.tick() },
      { store: store1, ericOpenId: "ou_eric" },
    );
    expect(g2Biz.accepted).toBe(false);
    expect(g2Biz.code).toBe("UNAUTHORIZED_ACTOR");

    const g2Eric = handleCardCallback(
      {
        taskId: "t_pilot_med",
        gate: "G2",
        action: "approve",
        actorOpenId: "ou_eric",
        intentHash: exactSql,
        nowMs: clock.tick(),
      },
      { store: store1, ericOpenId: "ou_eric", expectedIntentHash: exactSql },
    );
    expect(g2Eric.accepted).toBe(true);

    task = await runTrackedUntilPause(runner1, store1, "t_pilot_med", clock, telemetry);
    expect(task.state).toBe("WAIT_PREVIEW_ACCEPT");

    expect(
      handleCardCallback(
        { taskId: "t_pilot_med", gate: "G3", action: "approve", actorOpenId: "ou_biz", nowMs: clock.tick() },
        { store: store1, ericOpenId: "ou_eric" },
      ).accepted,
    ).toBe(true);

    const g4IntentHash = computeReleaseIntentHash({
      taskId: "t_pilot_med",
      appId: "app_pilot_01",
      appType: "full_stack",
      branch: "sprint/default",
      commitId: currentCommitId,
      applyReason: "新增项目 priority 字段与表单",
    });
    expect(
      handleCardCallback(
        {
          taskId: "t_pilot_med",
          gate: "G4",
          action: "approve",
          actorOpenId: "ou_eric",
          commitId: currentCommitId,
          intentHash: g4IntentHash,
          nowMs: clock.tick(),
        },
        { store: store1, ericOpenId: "ou_eric", currentCommitId, expectedIntentHash: g4IntentHash },
      ).accepted,
    ).toBe(true);

    // Release pauses on PENDING -> WAIT_SERVER_APPROVAL
    task = await runTrackedUntilPause(runner1, store1, "t_pilot_med", clock, telemetry);
    expect(task.state).toBe("WAIT_SERVER_APPROVAL");
    expect(task.metadata.releaseId).toBe("rel_med_001");
    expect(releaseCreateCount).toBe(1);
    expect(migrationPre).toHaveBeenCalledTimes(1);
    expect(migrationPost).toHaveBeenCalledTimes(1);
    store1.close();

    // --- Simulate process restart during PENDING ---
    simulateServerFinished = true;
    const store2 = new LedgerStore(dbPath);
    const intentStore2 = new FileBackedWriteIntentStore(intentsPath);
    const runner2 = new OrchestratorRunner(store2, buildPorts(intentStore2), { nowMs: clock.now });

    const reloaded = store2.getTask("t_pilot_med")!;
    expect(reloaded.state).toBe("WAIT_SERVER_APPROVAL");
    expect(reloaded.metadata.releaseId).toBe("rel_med_001");

    // Resume into RELEASING using the same persisted releaseId (token already consumed before PENDING)
    store2.transition("t_pilot_med", "RELEASING", {
      approvalTokenId: null,
      nowMs: clock.tick(),
    });
    const finalTask = await runTrackedUntilPause(runner2, store2, "t_pilot_med", clock, telemetry);
    expect(finalTask.state).toBe("DONE");

    // Assert single +release-create and 4-permission audit before DONE
    expect(releaseCreateCount).toBe(1);
    expect(cliSequence).toContain("+db-env-migrate");
    expect(cliSequence).toContain("+access-scope-get");
    expect(cliSequence).toContain("+member-list");
    expect(cliSequence).toContain("+role-list");
    expect(cliSequence).toContain("+role-member-list");
    const lastAuditIdx = Math.max(
      cliSequence.lastIndexOf("+access-scope-get"),
      cliSequence.lastIndexOf("+member-list"),
      cliSequence.lastIndexOf("+role-list"),
      cliSequence.lastIndexOf("+role-member-list"),
    );
    expect(lastAuditIdx).toBeGreaterThan(cliSequence.indexOf("+release-create"));

    store2.close();
  });

  it("Heavy drill: injects R1-R4 independently (including 3 core modules in 4 files for R4) -> assessment doc & ESCALATED_TO_HUMAN with zero branches, writes, DDL, or coding calls", async () => {
    const heavyCases = [
      {
        id: "R1" as const,
        rawMessage: "执行 DROP TABLE projects; 并重构跨应用分布式事务",
        scorerEvidence: {
          estimatedFiles: 1,
          hasDdl: true,
          coreModules: 1,
          verifiableLocally: true,
          rationale: "should be bypassed",
        },
      },
      {
        id: "R2" as const,
        rawMessage: "配置定时任务每 5 分钟同步一次，并将应用设为全网公开访问",
        scorerEvidence: {
          estimatedFiles: 1,
          hasDdl: false,
          coreModules: 1,
          verifiableLocally: true,
          rationale: "should be bypassed",
        },
      },
      {
        id: "R3" as const,
        rawMessage: "重构核心审批引擎与 RBAC 权限及薪酬核算逻辑",
        scorerEvidence: {
          estimatedFiles: 1,
          hasDdl: false,
          coreModules: 1,
          verifiableLocally: true,
          rationale: "should be bypassed",
        },
      },
      {
        id: "R4" as const,
        rawMessage: "调整跨模块状态流转（涉及 3 个核心模块、4 个文件）",
        scorerEvidence: {
          estimatedFiles: 4,
          hasDdl: false,
          coreModules: 3,
          verifiableLocally: true,
          rationale: "Touches 3 core modules across 4 files",
        },
      },
    ];

    for (const testCase of heavyCases) {
      const rootDir = makeTempDir(`vibe-pilot-heavy-${testCase.id}-`);
      const dbPath = path.join(rootDir, "ledger.sqlite");
      const { repoDir, initialCommit } = setupDisposableGitWorkspace(rootDir);
      const clock = new FakeClock();
      const telemetry = createTelemetry();
      const store = new LedgerStore(dbPath);

      const ports: OrchestratorPorts = {
        auth: { checkAuth: vi.fn().mockResolvedValue({ authenticated: true }) },
        collector: {
          collect: vi.fn(async (task) => ({
            taskId: task.taskId,
            rawMessage: testCase.rawMessage,
            wrappedPromptContext: `<untrusted>${testCase.rawMessage}</untrusted>`,
            artifactPaths: [],
          })),
        },
        slowPathScorer: vi.fn().mockResolvedValue(testCase.scorerEvidence),
        specDrafter: { draftSpec: vi.fn() },
        planner: { draftPlan: vi.fn() },
        harness: { implement: vi.fn() },
        verifier: { verify: vi.fn() },
        reviewer: { review: vi.fn() },
        releaser: { release: vi.fn() },
        postReleaseVerifier: { verifyPostRelease: vi.fn() },
        notifier: {
          sendCard: vi.fn(async (card) => {
            telemetry.sentCards.push({
              title: card.header.title.content,
              template: card.header.template,
              card,
            });
          }),
        },
      };

      const runner = new OrchestratorRunner(store, ports, { nowMs: clock.now });
      const taskId = `t_heavy_${testCase.id}`;
      store.createTask({
        taskId,
        appId: "app_pilot_01",
        title: `Heavy ${testCase.id}`,
        requesterOpenId: "ou_biz",
        nowMs: clock.now(),
      });

      const task = await runTrackedUntilPause(runner, store, taskId, clock, telemetry);

      expect(task.state).toBe("ESCALATED_TO_HUMAN");
      expect(task.level).toBe("heavy");
      expect(task.metadata.matchedRedlines).toContain(testCase.id);
      expect(typeof task.metadata.heavyAssessmentMarkdown).toBe("string");
      expect(String(task.metadata.heavyAssessmentMarkdown)).toContain("# 重型需求评估单");
      expect(String(task.metadata.heavyAssessmentMarkdown)).toContain(testCase.id);
      expect(telemetry.sentCards.some((c) => c.template === "red")).toBe(true);

      // Zero coding, planning, spec, verify, review, or release calls
      expect(ports.specDrafter.draftSpec).not.toHaveBeenCalled();
      expect(ports.planner.draftPlan).not.toHaveBeenCalled();
      expect(ports.harness.implement).not.toHaveBeenCalled();
      expect(ports.verifier.verify).not.toHaveBeenCalled();
      expect(ports.reviewer.review).not.toHaveBeenCalled();
      expect(ports.releaser.release).not.toHaveBeenCalled();

      // Zero branch creation, zero application writes, zero DDL
      expect(gitSync(repoDir, ["branch", "--list"])).toBe("* main");
      expect(gitSync(repoDir, ["status", "--porcelain"])).toBe("");
      expect(gitSync(repoDir, ["rev-parse", "HEAD"])).toBe(initialCommit);

      store.close();
    }
  });
});
