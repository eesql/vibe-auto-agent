import {
  validatePlanDoc,
  validateSpecDoc,
} from "../docs/spec-contract.js";
import { buildHitlCard, type FeishuCardJson } from "../feishu/cards.js";
import {
  type ApprovalTokenRecord,
  type LedgerStore,
  type TaskRecord,
  type WorkflowState,
} from "../ledger/state-machine.js";
import {
  evaluateTriage,
  type CollectedBundle,
  type SlowPathScorer,
  type TriageReport,
} from "../triage/triage-engine.js";

export interface AuthCheckResult {
  authenticated: boolean;
  qrUrl?: string;
  reason?: string;
}

export interface AuthPort {
  checkAuth(task: TaskRecord): Promise<AuthCheckResult>;
}

export interface CollectorPort {
  collect(task: TaskRecord): Promise<CollectedBundle>;
}

export interface SpecDrafterPort {
  draftSpec(
    task: TaskRecord,
    bundle: CollectedBundle,
    triage: TriageReport,
  ): Promise<{ specPath: string; markdown: string; docUrl?: string }>;
}

export interface PlannerPort {
  draftPlan(
    task: TaskRecord,
    specPath: string,
  ): Promise<{
    planPath: string;
    markdown: string;
    docUrl?: string;
    specExists?: (path: string) => boolean;
  }>;
}

export interface HarnessImplementResult {
  changedFiles: number;
  hasDdl: boolean;
  coreModules: number;
  verifiableLocally: boolean;
  commitId: string;
  summary?: string;
}

export interface HarnessPort {
  implement(
    task: TaskRecord,
    attempt: number,
  ): Promise<HarnessImplementResult>;
}

export interface VerifyResult {
  passed: boolean;
  failures?: string[];
  previewUrl?: string;
  reportPath?: string;
}

export interface VerifierPort {
  verify(task: TaskRecord, attempt: number): Promise<VerifyResult>;
}

export interface ReviewResult {
  approved: boolean;
  findings?: string[];
}

export interface ReviewerPort {
  review(task: TaskRecord, attempt: number): Promise<ReviewResult>;
}

export interface ReleasePortResult {
  releaseId: string;
  commitId: string;
  branch: string;
  status: string;
  needsServerApproval?: boolean;
}

export interface ReleaserPort {
  release(
    task: TaskRecord,
    approvalToken: ApprovalTokenRecord | undefined,
  ): Promise<ReleasePortResult>;
}

export interface PostReleaseVerifierPort {
  verifyPostRelease(
    task: TaskRecord,
  ): Promise<{ healthy: boolean; reason?: string }>;
}

export interface SpecBackfillerPort {
  backfill(task: TaskRecord): Promise<void>;
}

export interface NotifierPort {
  sendCard(card: FeishuCardJson, task: TaskRecord): Promise<void>;
}

export interface OrchestratorPorts {
  auth?: AuthPort;
  collector: CollectorPort;
  slowPathScorer?: SlowPathScorer;
  specDrafter: SpecDrafterPort;
  planner: PlannerPort;
  harness: HarnessPort;
  verifier: VerifierPort;
  reviewer: ReviewerPort;
  releaser: ReleaserPort;
  postReleaseVerifier: PostReleaseVerifierPort;
  specBackfiller?: SpecBackfillerPort;
  notifier?: NotifierPort;
}

export interface OrchestratorOptions {
  maxAutoFixRetries?: number;
  nowMs?: () => number;
}

const WAIT_OR_TERMINAL_STATES = new Set<WorkflowState>([
  "ESCALATED_TO_HUMAN",
  "WAIT_SPEC_CONFIRM",
  "WAIT_PLAN_CONFIRM",
  "WAIT_PREVIEW_ACCEPT",
  "WAIT_RELEASE_APPROVAL",
  "WAIT_SERVER_APPROVAL",
  "DONE",
  "FAILED_OR_ROLLBACK",
]);

/**
 * Deterministic 20-state workflow runner backed by SQLite LedgerStore
 * and dependency-injected execution ports.
 */
export class OrchestratorRunner {
  private readonly store: LedgerStore;
  private readonly ports: OrchestratorPorts;
  private readonly maxAutoFixRetries: number;
  private readonly nowMs: () => number;

  constructor(
    store: LedgerStore,
    ports: OrchestratorPorts,
    options: OrchestratorOptions = {},
  ) {
    this.store = store;
    this.ports = ports;
    this.maxAutoFixRetries = options.maxAutoFixRetries ?? 3;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /**
   * Advances a task by one deterministic step, persisting all state in SQLite.
   */
  async stepTask(taskId: string): Promise<TaskRecord> {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    if (WAIT_OR_TERMINAL_STATES.has(task.state)) {
      return task;
    }

    const nowMs = this.nowMs();

    if (task.state === "WAITING_AUTH") {
      if (!this.ports.auth) {
        return this.store.transition(taskId, task.resumeState ?? "INTAKE", {
          nowMs,
        });
      }
      const authStatus = await this.ports.auth.checkAuth(task);
      if (!authStatus.authenticated) {
        return task;
      }
      return this.store.transition(taskId, task.resumeState ?? "INTAKE", {
        nowMs,
      });
    }

    if (task.state === "INTAKE") {
      if (this.ports.auth) {
        const authStatus = await this.ports.auth.checkAuth(task);
        if (!authStatus.authenticated) {
          const paused = this.store.transition(taskId, "WAITING_AUTH", {
            nowMs,
          });
          await this.sendCardIfConfigured(
            buildHitlCard("AUTH_QR", {
              taskId,
              appName: task.appId,
              summary: authStatus.reason ?? "需要完成飞书用户授权以继续任务。",
              qrUrl: authStatus.qrUrl,
            }),
            paused,
          );
          return paused;
        }
      }
      return this.store.transition(taskId, "TRIAGING", { nowMs });
    }

    if (task.state === "TRIAGING") {
      const bundle = await this.ports.collector.collect(task);
      const report = await evaluateTriage(bundle, {
        slowPathScorer: this.ports.slowPathScorer,
      });

      if (report.level === "heavy" || report.matchedRedlines.length > 0) {
        const escalated = this.store.transition(taskId, "ESCALATED_TO_HUMAN", {
          level: "heavy",
          matchedRedlines: report.matchedRedlines,
          heavyAssessmentMarkdown: report.heavyAssessmentMarkdown,
          nowMs,
        });
        await this.sendCardIfConfigured(
          buildHitlCard("HEAVY_ESCALATION", {
            taskId,
            appName: task.appId,
            summary: `命中红线 (${report.matchedRedlines.join(", ")})，已熔断转人工评估，零分支与零代码写入。`,
          }),
          escalated,
        );
        return escalated;
      }

      return this.store.transition(taskId, "SPEC_DRAFTING", {
        level: report.level,
        collectedBundle: bundle,
        triageReport: report,
        nowMs,
      });
    }

    if (task.state === "SPEC_DRAFTING") {
      const bundle = task.metadata.collectedBundle as CollectedBundle;
      const triage = task.metadata.triageReport as TriageReport;
      const drafted = await this.ports.specDrafter.draftSpec(
        task,
        bundle,
        triage,
      );
      const specCheck = validateSpecDoc(drafted.markdown);
      if (!specCheck.valid) {
        return this.store.transition(taskId, "FAILED_OR_ROLLBACK", {
          specValidationErrors: specCheck.errors,
          nowMs,
        });
      }

      const waiting = this.store.transition(taskId, "WAIT_SPEC_CONFIRM", {
        specPath: drafted.specPath,
        nowMs,
      });
      await this.sendCardIfConfigured(
        buildHitlCard("G1", {
          taskId,
          appName: task.appId,
          summary: `Spec 已生成，请确认需求范围与 E2E 验收断言。`,
          specUrl: drafted.docUrl,
        }),
        waiting,
      );
      return waiting;
    }

    if (task.state === "PLANNING") {
      const specPath = task.specPath ?? "docs/spec.md";
      const planned = await this.ports.planner.draftPlan(task, specPath);
      const planCheck = validatePlanDoc(
        planned.markdown,
        planned.specExists ? { specExists: planned.specExists } : undefined,
      );
      if (!planCheck.valid) {
        return this.store.transition(taskId, "FAILED_OR_ROLLBACK", {
          planValidationErrors: planCheck.errors,
          nowMs,
        });
      }

      const waiting = this.store.transition(taskId, "WAIT_PLAN_CONFIRM", {
        planPath: planned.planPath,
        nowMs,
      });
      await this.sendCardIfConfigured(
        buildHitlCard("G2", {
          taskId,
          appName: task.appId,
          summary: `实施计划已就绪，需要 Eric 审批后进入编码阶段。`,
          planUrl: planned.docUrl,
        }),
        waiting,
      );
      return waiting;
    }

    if (task.state === "IMPLEMENTING") {
      const retries = Number(task.metadata.autoFixRetries ?? 0);
      const impl = await this.ports.harness.implement(task, retries);
      return this.store.transition(taskId, "VERIFYING", {
        commitId: impl.commitId,
        actualScope: {
          changedFiles: impl.changedFiles,
          hasDdl: impl.hasDdl,
          coreModules: impl.coreModules,
          verifiableLocally: impl.verifiableLocally,
        },
        implSummary: impl.summary,
        nowMs,
      });
    }

    if (task.state === "VERIFYING") {
      const retries = Number(task.metadata.autoFixRetries ?? 0);
      const verifyResult = await this.ports.verifier.verify(task, retries);
      if (!verifyResult.passed) {
        return this.handleAutoFixFailure(task, retries, {
          reasonKey: "lastVerifyFailures",
          details: verifyResult.failures ?? ["Verification failed"],
          nowMs,
        });
      }
      return this.store.transition(taskId, "ADV_REVIEW", {
        previewUrl: verifyResult.previewUrl,
        reportPath: verifyResult.reportPath,
        nowMs,
      });
    }

    if (task.state === "ADV_REVIEW") {
      const retries = Number(task.metadata.autoFixRetries ?? 0);
      const reviewResult = await this.ports.reviewer.review(task, retries);
      if (!reviewResult.approved) {
        return this.handleAutoFixFailure(task, retries, {
          reasonKey: "lastReviewFindings",
          details: reviewResult.findings ?? ["Adversarial review rejected"],
          nowMs,
        });
      }

      const waiting = this.store.transition(taskId, "WAIT_PREVIEW_ACCEPT", {
        nowMs,
      });
      await this.sendCardIfConfigured(
        buildHitlCard("G3", {
          taskId,
          appName: task.appId,
          summary: `本地 E2E 与对抗审查已通过，请业务方验收本地预览。`,
          previewUrl:
            typeof task.metadata.previewUrl === "string"
              ? task.metadata.previewUrl
              : undefined,
        }),
        waiting,
      );
      return waiting;
    }

    if (task.state === "RELEASING") {
      const tokenId =
        typeof task.metadata.approvalTokenId === "string"
          ? task.metadata.approvalTokenId
          : undefined;

      let consumedToken: ApprovalTokenRecord | undefined;
      if (tokenId) {
        const row = this.store.db
          .prepare("SELECT intent_hash FROM approval_tokens WHERE token_id = ?")
          .get(tokenId) as { intent_hash: string } | undefined;
        if (row) {
          consumedToken = this.store.consumeApprovalToken({
            tokenId,
            intentHash: row.intent_hash,
            nowMs,
          });
        }
      }

      const acquired = this.store.acquireReleaseLock(
        task.appId,
        task.taskId,
        nowMs,
      );
      if (!acquired) {
        return this.store.transition(taskId, "FAILED_OR_ROLLBACK", {
          suspendReason: "RELEASE_LOCK_CONTENTION",
          nowMs,
        });
      }

      try {
        const releaseResult = await this.ports.releaser.release(
          task,
          consumedToken,
        );
        this.store.recordRelease({
          releaseId: releaseResult.releaseId,
          taskId: task.taskId,
          appId: task.appId,
          commitId: releaseResult.commitId,
          branch: releaseResult.branch,
          status: releaseResult.status,
          idempotencyKey: `${task.taskId}:${releaseResult.commitId}`,
          nowMs,
        });

        return this.store.transition(
          taskId,
          releaseResult.needsServerApproval
            ? "WAIT_SERVER_APPROVAL"
            : "POST_RELEASE_VERIFY",
          {
            releaseId: releaseResult.releaseId,
            nowMs,
          },
        );
      } finally {
        this.store.releaseReleaseLock(task.appId, task.taskId);
      }
    }

    if (task.state === "POST_RELEASE_VERIFY") {
      const health = await this.ports.postReleaseVerifier.verifyPostRelease(task);
      if (!health.healthy) {
        const nextState =
          task.releaseProfile === "v1" ? "ROLLING_BACK" : "FAILED_OR_ROLLBACK";
        return this.store.transition(taskId, nextState, {
          postReleaseFailure: health.reason,
          nowMs,
        });
      }

      if (this.ports.specBackfiller) {
        await this.ports.specBackfiller.backfill(task);
      }

      const done = this.store.transition(taskId, "DONE", { nowMs });
      await this.sendCardIfConfigured(
        buildHitlCard("DELIVERED", {
          taskId,
          appName: task.appId,
          summary: `任务已成功发布并通过上线后验收。`,
          commitId:
            typeof task.metadata.commitId === "string"
              ? task.metadata.commitId
              : undefined,
        }),
        done,
      );
      return done;
    }

    if (task.state === "CANARY_WATCH") {
      return this.store.transition(taskId, "DONE", { nowMs });
    }

    if (task.state === "ROLLING_BACK") {
      return this.store.transition(taskId, "FAILED_OR_ROLLBACK", { nowMs });
    }

    return task;
  }

  /**
   * Advances a task until it reaches a wait state, terminal state, or `maxSteps`.
   */
  async runUntilPause(taskId: string, maxSteps = 30): Promise<TaskRecord> {
    let current = this.store.getTask(taskId);
    if (!current) {
      throw new Error(`Task not found: ${taskId}`);
    }

    for (let i = 0; i < maxSteps; i += 1) {
      if (WAIT_OR_TERMINAL_STATES.has(current.state)) {
        return current;
      }
      const next = await this.stepTask(taskId);
      if (next.state === current.state && next.version === current.version) {
        return next;
      }
      current = next;
    }
    return current;
  }

  private handleAutoFixFailure(
    task: TaskRecord,
    currentRetries: number,
    info: { reasonKey: string; details: string[]; nowMs: number },
  ): TaskRecord {
    const nextRetries = currentRetries + 1;
    if (nextRetries >= this.maxAutoFixRetries) {
      return this.store.transition(task.taskId, "FAILED_OR_ROLLBACK", {
        autoFixRetries: nextRetries,
        suspendReason: "MAX_AUTO_FIX_RETRIES_EXCEEDED",
        [info.reasonKey]: info.details,
        nowMs: info.nowMs,
      });
    }

    return this.store.transition(task.taskId, "IMPLEMENTING", {
      autoFixRetries: nextRetries,
      [info.reasonKey]: info.details,
      nowMs: info.nowMs,
    });
  }

  private async sendCardIfConfigured(
    card: FeishuCardJson,
    task: TaskRecord,
  ): Promise<void> {
    if (this.ports.notifier) {
      await this.ports.notifier.sendCard(card, task);
    }
  }
}
