import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgyCliRunner } from "../agy/cli-runner.js";
import {
  buildAutoFixPrompt,
  buildDevImplementPrompt,
  buildFollowUpPrompt,
  buildIndependentReviewPrompt,
  buildInitialPlanPrompt,
  buildInitialSpecPrompt,
  buildPlanFollowUpPrompt,
  buildReleasePrompt,
  extractMarkdownHeadingSlug,
  parseAgyPlanReply,
  parseAgySpecReply,
  parseReleaseReply,
  parseReviewReply,
} from "../agy/prompt-builder.js";
import type { BotConfig, ProjectConfig, ProjectsRegistry } from "../config.js";
import type { BotStore, SessionRecord } from "../db.js";
import {
  cleanupWorktree,
  commitPushAndCreatePr,
  createIsolatedWorktree,
  inspectRepoReleaseContext,
  inspectWorktreeChanges,
  mergePrAndSyncMain,
  runUiVerification,
  runVerifyCommands,
} from "../dev/worktree-runner.js";
import type { ParsedCardAction, ParsedImMessage } from "../feishu/event-parser.js";
import {
  buildClosedSessionCard,
  buildDevReviewCard,
  buildLockedPlanCard,
  buildLockedSpecCard,
  buildPlanReviewCard,
  buildPrCreatedCard,
  buildPrMergedCard,
  buildProjectSelectCard,
  buildReleaseConfirmCard,
  buildReleaseResultCard,
  buildSpecReviewCard,
  CARD_PREVIEW_MAX_BYTES,
  splitMarkdownChunks,
  type FeishuTransport,
} from "../feishu/transport.js";
import { normalizeIncomingMessage } from "../intake/normalizer.js";
import {
  NoopPhase2Executor,
  type Phase2ExecutorPort,
  type PlanHandoffRecord,
  type SpecHandoffRecord,
} from "./phase2-port.js";

class ConcurrencySemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      next?.();
    }
  }
}

export interface WorktreeOps {
  createIsolatedWorktree: typeof createIsolatedWorktree;
  runVerifyCommands: typeof runVerifyCommands;
  inspectWorktreeChanges: typeof inspectWorktreeChanges;
  commitPushAndCreatePr: typeof commitPushAndCreatePr;
  cleanupWorktree: typeof cleanupWorktree;
  runUiVerification?: typeof runUiVerification;
  inspectRepoReleaseContext?: typeof inspectRepoReleaseContext;
  mergePrAndSyncMain?: typeof mergePrAndSyncMain;
}

export interface SessionServiceDeps {
  config: BotConfig;
  registry: ProjectsRegistry;
  store: BotStore;
  transport: FeishuTransport;
  agyRunner: AgyCliRunner;
  phase2Port?: Phase2ExecutorPort;
  worktreeOps?: WorktreeOps;
  nowMs?: () => number;
  onError?: (err: unknown) => void;
}

function formatDatePrefix(ms: number): string {
  const d = new Date(ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function sanitizeSlug(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/g, "");
  return cleaned || fallback;
}

function sanitizeBranchToken(raw: string | undefined, fallback: string): string {
  const ascii = (raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/g, "");
  return ascii || fallback;
}

function normalizeSlashText(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:\*\*|__|`|\\\*)+/, "")
    .replace(/(?:\*\*|__|`|\\\*)+$/, "")
    .trim();
}

export class SessionService {
  private readonly config: BotConfig;
  private readonly registry: ProjectsRegistry;
  private readonly store: BotStore;
  private readonly transport: FeishuTransport;
  private readonly agyRunner: AgyCliRunner;
  private readonly phase2Port: Phase2ExecutorPort;
  private readonly worktreeOps: WorktreeOps;
  private readonly nowMs: () => number;
  private readonly onError: (err: unknown) => void;
  private readonly semaphore: ConcurrencySemaphore;
  private readonly sessionQueues = new Map<string, Promise<void>>();

  constructor(deps: SessionServiceDeps) {
    this.config = deps.config;
    this.registry = deps.registry;
    this.store = deps.store;
    this.transport = deps.transport;
    this.agyRunner = deps.agyRunner;
    this.phase2Port = deps.phase2Port ?? new NoopPhase2Executor();
    this.worktreeOps = deps.worktreeOps ?? {
      createIsolatedWorktree,
      runVerifyCommands,
      inspectWorktreeChanges,
      commitPushAndCreatePr,
      cleanupWorktree,
      runUiVerification,
      inspectRepoReleaseContext,
      mergePrAndSyncMain,
    };
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.onError =
      deps.onError ??
      ((err) => {
        console.error("[feishu-agy-bot] session error:", err);
      });
    this.semaphore = new ConcurrencySemaphore(deps.config.maxConcurrentAgyTurns);
  }

  private isMessageAllowed(msg: ParsedImMessage): boolean {
    if (msg.senderType === "bot") return false;
    if (msg.chatType === "p2p") {
      return (
        this.config.allowedUserIds.length > 0 &&
        this.config.allowedUserIds.includes(msg.senderId)
      );
    }
    const chatOk =
      this.config.allowedChatIds.length > 0 &&
      this.config.allowedChatIds.includes(msg.chatId);
    if (!chatOk) return false;
    if (this.config.groupRequireUserAllowlist) {
      return this.config.allowedUserIds.includes(msg.senderId);
    }
    return true;
  }

  private isGroupRootTriggered(msg: ParsedImMessage): boolean {
    const trimmed = msg.content.trim();
    if (/^\/spec(?:\s|$)/i.test(trimmed)) {
      return true;
    }
    if (this.config.botOpenId) {
      return msg.mentions.some((m) => m.id === this.config.botOpenId);
    }
    return msg.mentions.length > 0;
  }

  private extractExplicitProjectSlug(text: string): string | undefined {
    const repoCmd = text.match(/(?:^|\s)\/repo\s+([a-zA-Z0-9._-]+)/);
    if (repoCmd?.[1] && this.registry.projects[repoCmd[1]]) {
      return repoCmd[1];
    }
    const hashTag = text.match(/(?:^|\s)#([a-zA-Z0-9._-]+)/);
    if (hashTag?.[1] && this.registry.projects[hashTag[1]]) {
      return hashTag[1];
    }
    return undefined;
  }

  private resolveProjectForNewSession(msg: ParsedImMessage): ProjectConfig | undefined {
    const explicit = this.extractExplicitProjectSlug(msg.content);
    if (explicit) return this.registry.projects[explicit];

    const bound = this.registry.chatBindings[msg.chatId];
    if (bound && this.registry.projects[bound]) {
      return this.registry.projects[bound];
    }

    if (
      this.registry.defaultProject &&
      this.registry.projects[this.registry.defaultProject]
    ) {
      return this.registry.projects[this.registry.defaultProject];
    }

    const all = Object.values(this.registry.projects);
    if (all.length === 1) {
      return all[0];
    }
    return undefined;
  }

  private findTrackedSession(msg: ParsedImMessage): SessionRecord | undefined {
    if (msg.rootId) {
      const byRoot = this.store.findSessionByRootMessage(msg.rootId);
      if (byRoot) return byRoot;
    }
    if (msg.replyTo) {
      const byReply = this.store.findSessionByMessageId(msg.replyTo);
      if (byReply) return byReply;
    }
    return undefined;
  }

  private enqueueForSession(sessionId: string, work: () => Promise<void>): void {
    const prev = this.sessionQueues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(work)
      .catch((err) => {
        this.onError(err);
      })
      .finally(() => {
        if (this.sessionQueues.get(sessionId) === next) {
          this.sessionQueues.delete(sessionId);
        }
      });
    this.sessionQueues.set(sessionId, next);
  }

  async drain(): Promise<void> {
    while (this.sessionQueues.size > 0) {
      await Promise.allSettled([...this.sessionQueues.values()]);
    }
  }

  async handleMessage(msg: ParsedImMessage): Promise<void> {
    if (!this.isMessageAllowed(msg)) {
      return;
    }

    const existing = this.findTrackedSession(msg);
    if (existing) {
      await this.handleThreadFollowUp(existing, msg);
      return;
    }

    if (msg.chatType === "group" && !this.isGroupRootTriggered(msg)) {
      return;
    }

    const rootText = msg.content.trim();
    if (await this.tryHandleGlobalSlashCommand(msg, msg.messageId)) {
      return;
    }

    const project = this.resolveProjectForNewSession(msg);
    if (!project) {
      const session = this.store.createSession({
        rootMessageId: msg.messageId,
        chatId: msg.chatId,
        chatType: msg.chatType,
        creatorOpenId: msg.senderId,
        status: "WAITING_PROJECT",
        pendingInitialMessageJson: JSON.stringify(msg),
        nowMs: this.nowMs(),
      });
      const card = buildProjectSelectCard({
        sessionId: session.sessionId,
        projects: Object.values(this.registry.projects),
        previewText: msg.content || "(附件/转发消息)",
      });
      const sent = await this.transport.replyCardInThread(msg.messageId, card);
      this.store.updateSession(session.sessionId, {
        activeCardMessageId: sent.messageId,
        updatedAtMs: this.nowMs(),
      });
      return;
    }

    const session = this.store.createSession({
      rootMessageId: msg.messageId,
      chatId: msg.chatId,
      chatType: msg.chatType,
      creatorOpenId: msg.senderId,
      projectSlug: project.slug,
      executionTarget: project.executionTarget,
      status: "EVALUATING",
      nowMs: this.nowMs(),
    });

    this.enqueueForSession(session.sessionId, () =>
      this.executeTurn(session.sessionId, msg, true),
    );
  }

  private async handleThreadFollowUp(
    session: SessionRecord,
    msg: ParsedImMessage,
  ): Promise<void> {
    const trimmed = normalizeSlashText(msg.content);
    if (trimmed.startsWith("//")) {
      return;
    }

    if (
      await this.tryHandleGlobalSlashCommand(
        msg,
        session.rootMessageId,
        session.projectSlug,
      )
    ) {
      return;
    }

    if (session.status === "WAITING_PROJECT") {
      return;
    }

    if (session.status === "SPEC_CONFIRMED" && /^\/plan(?:\s|$)/i.test(trimmed)) {
      this.enqueueForSession(session.sessionId, () =>
        this.executePlanTurn(session.sessionId, msg, true),
      );
      return;
    }

    if (session.status === "PLAN_CONFIRMED" && /^\/dev(?:\s|$)/i.test(trimmed)) {
      this.enqueueForSession(session.sessionId, () =>
        this.executeDevPipeline(session.sessionId),
      );
      return;
    }

    if (session.status === "DEV_WAITING_PR") {
      this.enqueueForSession(session.sessionId, () =>
        this.executeDevPipeline(session.sessionId, msg),
      );
      return;
    }

    if (session.status === "DEV_RUNNING") {
      return;
    }

    if (
      session.status === "SPEC_CONFIRMED" ||
      session.status === "PLAN_CONFIRMED" ||
      session.status === "PR_CREATED" ||
      session.status === "PR_MERGED" ||
      session.status === "CLOSED"
    ) {
      if (session.status === "PR_CREATED" && /^\/merge(?:\s|$)/i.test(trimmed)) {
        this.enqueueForSession(session.sessionId, () =>
          this.executeMergePr(session.sessionId, msg.senderId),
        );
        return;
      }
      if (!/^\/reopen(?:\s|$)/i.test(trimmed)) {
        return;
      }
      const nextStatus =
        session.status === "PLAN_CONFIRMED" ? "PLAN_WAITING_FEEDBACK" : "WAITING_FEEDBACK";
      this.store.updateSession(session.sessionId, {
        status: nextStatus,
        updatedAtMs: this.nowMs(),
      });
      const rest = trimmed.replace(/^\/reopen\s*/i, "").trim();
      if (!rest) {
        await this.transport.replyTextInThread(
          session.rootMessageId,
          "🔓 会话已重新激活，请直接回复你的修订说明。",
        );
        return;
      }
      msg = { ...msg, content: rest };
      session = this.store.getSession(session.sessionId)!;
    }

    if (
      session.status === "PLANNING" ||
      session.status === "PLAN_WAITING_FEEDBACK"
    ) {
      this.enqueueForSession(session.sessionId, () =>
        this.executePlanTurn(session.sessionId, msg, false),
      );
      return;
    }

    this.enqueueForSession(session.sessionId, () => {
      const latest = this.store.getSession(session.sessionId);
      const isInitialRetry = !latest?.agyConversationId;
      return this.executeTurn(session.sessionId, msg, isInitialRetry);
    });
  }

  private async executeTurn(
    sessionId: string,
    msg: ParsedImMessage,
    isInitialTurn: boolean,
  ): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session || !session.projectSlug) return;
    const project = this.registry.projects[session.projectSlug];
    if (!project) return;

    this.store.updateSession(sessionId, {
      status: "EVALUATING",
      updatedAtMs: this.nowMs(),
    });

    const progressMsg = await this.transport.replyTextInThread(
      session.rootMessageId,
      `⏳ [${project.name}] 正在${isInitialTurn ? "结合代码库评估需求" : "续接会话修订 Spec"}...`,
    );

    const requirement = await normalizeIncomingMessage({
      message: msg,
      sessionId,
      runsDir: this.config.runsDir,
      transport: this.transport,
      includeQuotedParent: isInitialTurn,
    });

    const prompt = isInitialTurn
      ? buildInitialSpecPrompt({ project, requirement })
      : buildFollowUpPrompt({ requirement });

    this.store.appendTurn({
      sessionId,
      triggerMessageId: msg.messageId,
      role: "user",
      promptOrResponse: requirement.rawText,
      durationMs: 0,
      createdAtMs: this.nowMs(),
    });

    const workingDir =
      project.executionTarget === "local" && project.repoDir
        ? project.repoDir
        : path.join(this.config.runsDir, sessionId);
    if (project.executionTarget === "remote") {
      await fs.mkdir(workingDir, { recursive: true });
    }

    let lastEditMs = 0;
    const result = await this.semaphore.run(() =>
      this.agyRunner.runTurn({
        project,
        prompt,
        conversationId: session.agyConversationId,
        attachmentDir: requirement.attachmentDir,
        workingDir,
        timeoutSec: this.config.agyTurnTimeoutSec,
        idleTimeoutSec: this.config.agyIdleTimeoutSec,
        model: this.config.agyModel,
        onConversationId: (convId) => {
          this.store.updateSession(sessionId, {
            agyConversationId: convId,
            updatedAtMs: this.nowMs(),
          });
        },
        onProgress: (toolName) => {
          const now = this.nowMs();
          if (now - lastEditMs >= this.config.progressEditIntervalMs) {
            lastEditMs = now;
            void this.transport
              .editMessageText(
                progressMsg.messageId,
                `⏳ [${project.name}] 正在分析代码库（最近步骤：${toolName}）...`,
              )
              .catch(() => undefined);
          }
        },
      }),
    );

    if (!result.ok) {
      const nextStatus = isInitialTurn && !session.latestSpecMarkdown ? "FAILED" : "WAITING_FEEDBACK";
      this.store.updateSession(sessionId, {
        status: nextStatus,
        agyConversationId: result.conversationId ?? session.agyConversationId,
        updatedAtMs: this.nowMs(),
      });
      await this.transport.editMessageText(
        progressMsg.messageId,
        `❌ [${project.name}] Antigravity 执行失败：${result.error ?? "未知错误"}`,
      );
      return;
    }

    const parsed = parseAgySpecReply(result.response);
    const warnings = [...requirement.warnings];
    if (result.unexpectedDirtyFiles.length > 0) {
      warnings.push(
        `检测到规划期意外修改文件（请人工检查）：${result.unexpectedDirtyFiles.join(", ")}`,
      );
    }

    const latestSpec = parsed.specMarkdown ?? session.latestSpecMarkdown ?? "";
    const latestSlug = parsed.topicSlug ?? session.topicSlug;
    const convId = result.conversationId ?? session.agyConversationId;

    this.store.appendTurn({
      sessionId,
      triggerMessageId: msg.messageId,
      role: "assistant",
      promptOrResponse: result.response,
      durationMs: result.durationMs,
      tokenUsageJson: result.usage ? JSON.stringify(result.usage) : undefined,
      createdAtMs: this.nowMs(),
    });

    await this.transport
      .editMessageText(
        progressMsg.messageId,
        `✅ [${project.name}] 评估完成（耗时 ${(result.durationMs / 1000).toFixed(1)}s）`,
      )
      .catch(() => undefined);

    const reviewCard = buildSpecReviewCard({
      sessionId,
      projectName: project.name,
      executionTarget: project.executionTarget,
      summaryMarkdown: parsed.displayMarkdown,
      specMarkdown: latestSpec,
      agyConversationId: convId,
      warnings,
    });
    const cardSent = await this.transport.replyCardInThread(
      session.rootMessageId,
      reviewCard,
    );

    if (
      latestSpec.trim() &&
      Buffer.byteLength(latestSpec, "utf8") > CARD_PREVIEW_MAX_BYTES - 1_500
    ) {
      const chunks = splitMarkdownChunks(latestSpec, 10_000, 4);
      for (let i = 0; i < chunks.length; i += 1) {
        await this.transport
          .replyTextInThread(
            session.rootMessageId,
            `📄 [Spec 完整内容 ${i + 1}/${chunks.length}]\n\n${chunks[i]}`,
          )
          .catch(() => undefined);
      }
    }

    const currentBeforeWrite = this.store.getSession(sessionId);
    if (
      !currentBeforeWrite ||
      currentBeforeWrite.status === "SPEC_CONFIRMED" ||
      currentBeforeWrite.status === "CLOSED"
    ) {
      return;
    }

    this.store.updateSession(sessionId, {
      agyConversationId: convId,
      latestSpecMarkdown: latestSpec || undefined,
      topicSlug: latestSlug,
      activeCardMessageId: cardSent.messageId,
      status: "WAITING_FEEDBACK",
      updatedAtMs: this.nowMs(),
    });
  }

  private async executePlanTurn(
    sessionId: string,
    msg: ParsedImMessage | undefined,
    isInitialPlan: boolean,
  ): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session || !session.projectSlug) return;
    const project = this.registry.projects[session.projectSlug];
    if (!project) return;

    this.store.updateSession(sessionId, {
      status: "PLANNING",
      updatedAtMs: this.nowMs(),
    });

    const progressMsg = await this.transport.replyTextInThread(
      session.rootMessageId,
      `⏳ [${project.name}] 正在${isInitialPlan ? "基于已锁定 Spec 生成开发计划" : "修订开发计划"}...`,
    );

    let prompt: string;
    let warnings: string[] = [];
    let attachmentDir: string | undefined;
    let triggerMsgId = session.rootMessageId;

    if (isInitialPlan) {
      prompt = buildInitialPlanPrompt({
        project,
        specPath: session.confirmedSpecPath ?? "docs/superpowers/specs/spec.md",
        specMarkdown: session.latestSpecMarkdown ?? "",
      });
      this.store.appendTurn({
        sessionId,
        triggerMessageId: msg?.messageId ?? session.rootMessageId,
        role: "user",
        promptOrResponse: "/plan",
        durationMs: 0,
        createdAtMs: this.nowMs(),
      });
    } else if (msg) {
      triggerMsgId = msg.messageId;
      const requirement = await normalizeIncomingMessage({
        message: msg,
        sessionId,
        runsDir: this.config.runsDir,
        transport: this.transport,
        includeQuotedParent: false,
      });
      warnings = [...requirement.warnings];
      attachmentDir = requirement.attachmentDir;
      prompt = buildPlanFollowUpPrompt({ requirement });
      this.store.appendTurn({
        sessionId,
        triggerMessageId: msg.messageId,
        role: "user",
        promptOrResponse: requirement.rawText,
        durationMs: 0,
        createdAtMs: this.nowMs(),
      });
    } else {
      return;
    }

    const workingDir =
      project.executionTarget === "local" && project.repoDir
        ? project.repoDir
        : path.join(this.config.runsDir, sessionId);
    if (project.executionTarget === "remote") {
      await fs.mkdir(workingDir, { recursive: true });
    }

    let lastEditMs = 0;
    const result = await this.semaphore.run(() =>
      this.agyRunner.runTurn({
        project,
        prompt,
        conversationId: session.agyConversationId,
        attachmentDir,
        workingDir,
        timeoutSec: this.config.agyTurnTimeoutSec,
        idleTimeoutSec: this.config.agyIdleTimeoutSec,
        model: this.config.agyModel,
        onConversationId: (convId) => {
          this.store.updateSession(sessionId, {
            agyConversationId: convId,
            updatedAtMs: this.nowMs(),
          });
        },
        onProgress: (toolName) => {
          const now = this.nowMs();
          if (now - lastEditMs >= this.config.progressEditIntervalMs) {
            lastEditMs = now;
            void this.transport
              .editMessageText(
                progressMsg.messageId,
                `⏳ [${project.name}] 正在编写开发计划（最近步骤：${toolName}）...`,
              )
              .catch(() => undefined);
          }
        },
      }),
    );

    if (!result.ok) {
      this.store.updateSession(sessionId, {
        status: session.latestPlanMarkdown ? "PLAN_WAITING_FEEDBACK" : "SPEC_CONFIRMED",
        agyConversationId: result.conversationId ?? session.agyConversationId,
        updatedAtMs: this.nowMs(),
      });
      await this.transport
        .editMessageText(
          progressMsg.messageId,
          `❌ [${project.name}] 开发计划生成失败：${result.error ?? "未知错误"}`,
        )
        .catch(() => undefined);
      return;
    }

    const parsed = parseAgyPlanReply(result.response);
    if (result.unexpectedDirtyFiles.length > 0) {
      warnings.push(
        `检测到规划期意外修改文件（请人工检查）：${result.unexpectedDirtyFiles.join(", ")}`,
      );
    }

    const latestPlan = parsed.planMarkdown ?? session.latestPlanMarkdown ?? "";
    const convId = result.conversationId ?? session.agyConversationId;

    this.store.appendTurn({
      sessionId,
      triggerMessageId: triggerMsgId,
      role: "assistant",
      promptOrResponse: result.response,
      durationMs: result.durationMs,
      tokenUsageJson: result.usage ? JSON.stringify(result.usage) : undefined,
      createdAtMs: this.nowMs(),
    });

    await this.transport
      .editMessageText(
        progressMsg.messageId,
        `✅ [${project.name}] 开发计划生成完成（耗时 ${(result.durationMs / 1000).toFixed(1)}s）`,
      )
      .catch(() => undefined);

    const planCard = buildPlanReviewCard({
      sessionId,
      projectName: project.name,
      executionTarget: project.executionTarget,
      summaryMarkdown: parsed.displayMarkdown,
      planMarkdown: latestPlan,
      agyConversationId: convId,
      warnings,
    });
    const cardSent = await this.transport.replyCardInThread(
      session.rootMessageId,
      planCard,
    );

    if (
      latestPlan.trim() &&
      Buffer.byteLength(latestPlan, "utf8") > CARD_PREVIEW_MAX_BYTES - 1_500
    ) {
      const chunks = splitMarkdownChunks(latestPlan, 10_000, 4);
      for (let i = 0; i < chunks.length; i += 1) {
        await this.transport
          .replyTextInThread(
            session.rootMessageId,
            `📋 [开发计划完整内容 ${i + 1}/${chunks.length}]\n\n${chunks[i]}`,
          )
          .catch(() => undefined);
      }
    }

    const currentBeforeWrite = this.store.getSession(sessionId);
    if (
      !currentBeforeWrite ||
      currentBeforeWrite.status === "PLAN_CONFIRMED" ||
      currentBeforeWrite.status === "CLOSED"
    ) {
      return;
    }

    this.store.updateSession(sessionId, {
      agyConversationId: convId,
      latestPlanMarkdown: latestPlan || undefined,
      activeCardMessageId: cardSent.messageId,
      status: "PLAN_WAITING_FEEDBACK",
      updatedAtMs: this.nowMs(),
    });
  }

  private async executeDevPipeline(
    sessionId: string,
    followUpMsg?: ParsedImMessage,
  ): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session || !session.projectSlug) return;
    const project = this.registry.projects[session.projectSlug];
    if (!project) return;

    if (project.executionTarget !== "local" || !project.repoDir) {
      await this.transport
        .replyTextInThread(
          session.rootMessageId,
          "⚠️ 自动开发与隔离 worktree 当前仅支持 `executionTarget: \"local\"` 本地/云主机仓库。",
        )
        .catch(() => undefined);
      return;
    }

    const prevStatus = session.status;
    this.store.updateSession(sessionId, {
      status: "DEV_RUNNING",
      updatedAtMs: this.nowMs(),
    });

    const progressMsg = await this.transport.replyTextInThread(
      session.rootMessageId,
      `🚀 [${project.name}] 正在准备隔离 git worktree 并启动自动开发与测试...`,
    );

    const shortId = sessionId.slice(0, 8);
    const branchName =
      session.branchName ??
      `bot/${sanitizeBranchToken(session.topicSlug, "task")}-${shortId}`;
    const worktreePath =
      session.worktreePath ??
      path.join(this.config.runsDir, sessionId, "worktree");

    try {
      const existingWorktree =
        Boolean(session.worktreePath) && fsSync.existsSync(worktreePath);
      if (!existingWorktree) {
        await this.worktreeOps.createIsolatedWorktree({
          repoDir: project.repoDir,
          worktreePath,
          branchName,
          baseBranch: project.baseBranch ?? "main",
        });
        this.store.updateSession(sessionId, {
          worktreePath,
          branchName,
          updatedAtMs: this.nowMs(),
        });
      }

      let devPrompt: string;
      if (followUpMsg) {
        const req = await normalizeIncomingMessage({
          message: followUpMsg,
          sessionId,
          runsDir: this.config.runsDir,
          transport: this.transport,
          includeQuotedParent: false,
        });
        devPrompt = `用户在开发验收阶段提出了以下修改要求，请在当前隔离 worktree 中直接修改并确保单测通过（严禁 git push）：\n${req.wrappedContext}`;
      } else {
        const basePrompt = buildDevImplementPrompt({
          project,
          specPath: session.confirmedSpecPath ?? "docs/superpowers/specs/spec.md",
          planPath: session.confirmedPlanPath ?? "docs/superpowers/plans/plan.md",
          specMarkdown: session.latestSpecMarkdown ?? "",
          planMarkdown: session.latestPlanMarkdown ?? "",
        });
        devPrompt = existingWorktree
          ? `${basePrompt}\n\n【断点续跑提示】当前隔离 worktree 已保留上一轮未完成的代码改动，请先用 git status / git diff 检视已有文件进度，直接从断点接着完成剩余 Task 与测试，不要推倒重写已完成部分。`
          : basePrompt;
      }

      let currentConvId = session.agyConversationId;
      const runDevTurn = async (prompt: string, label: string) => {
        let lastEditMs = 0;
        return this.semaphore.run(() =>
          this.agyRunner.runTurn({
            project,
            prompt,
            conversationId: currentConvId,
            executionMode: "auto",
            workingDir: worktreePath,
            timeoutSec: this.config.agyDevTimeoutSec,
            idleTimeoutSec: this.config.agyIdleTimeoutSec,
            model: this.config.agyModel,
            onConversationId: (cid) => {
              currentConvId = cid;
              this.store.updateSession(sessionId, {
                agyConversationId: cid,
                updatedAtMs: this.nowMs(),
              });
            },
            onProgress: (toolName) => {
              const now = this.nowMs();
              if (now - lastEditMs >= this.config.progressEditIntervalMs) {
                lastEditMs = now;
                void this.transport
                  .editMessageText(
                    progressMsg.messageId,
                    `🛠️ [${project.name}] ${label}（最近步骤：${toolName}）...`,
                  )
                  .catch(() => undefined);
              }
            },
          }),
        );
      };

      const implResult = await runDevTurn(devPrompt, "正在隔离分支编码");
      if (!implResult.ok) {
        throw new Error(`自动编码失败：${implResult.error ?? "未知错误"}`);
      }

      const commands = project.verifyCommands ?? [];
      let verifySummary = "- (未配置 verifyCommands，已跳过自动验证)";
      if (commands.length > 0) {
        let attempt = 0;
        let verifyRes = await this.worktreeOps.runVerifyCommands({
          cwd: worktreePath,
          commands,
        });

        while (!verifyRes.passed && attempt < this.config.maxAutoFixRetries) {
          attempt += 1;
          const failed = verifyRes.results[verifyRes.results.length - 1];
          const failureText = `命令：${failed.command}\n退出码：${failed.exitCode}\n输出尾部：\n${failed.outputTail}`;
          await this.transport
            .editMessageText(
              progressMsg.messageId,
              `🔧 [${project.name}] 验证命令失败，正在进行第 ${attempt}/${this.config.maxAutoFixRetries} 轮自动修复...`,
            )
            .catch(() => undefined);

          const fixRes = await runDevTurn(
            buildAutoFixPrompt({
              failuresSummary: failureText,
              attempt,
              maxAttempts: this.config.maxAutoFixRetries,
            }),
            `自动修复第 ${attempt} 轮`,
          );
          if (!fixRes.ok) {
            throw new Error(`自动修复失败：${fixRes.error ?? "未知错误"}`);
          }
          verifyRes = await this.worktreeOps.runVerifyCommands({
            cwd: worktreePath,
            commands,
          });
        }

        verifySummary = verifyRes.results
          .map(
            (r) =>
              `- ${r.exitCode === 0 ? "✅" : "❌"} \`${r.command}\` (exit=${r.exitCode}, ${(r.durationMs / 1000).toFixed(1)}s)`,
          )
          .join("\n");

        if (!verifyRes.passed) {
          const lastFailed = verifyRes.results[verifyRes.results.length - 1];
          throw new Error(
            `验证命令在 ${this.config.maxAutoFixRetries} 轮自动修复后仍失败（${lastFailed.command}）：\n${lastFailed.outputTail.slice(-600)}`,
          );
        }
      }

      let uiScreenshots: string[] = [];
      let uiPassed = true;
      if (project.uiVerifyCommand) {
        await this.transport
          .editMessageText(
            progressMsg.messageId,
            `🖥️ [${project.name}] 代码门禁通过，正在执行无头浏览器 UI 验收...`,
          )
          .catch(() => undefined);
        const uiRunner = this.worktreeOps.runUiVerification ?? runUiVerification;
        const uiRes = await uiRunner({
          cwd: worktreePath,
          command: project.uiVerifyCommand,
          screenshotsDir: project.uiScreenshotsDir,
        });
        uiPassed = uiRes.passed;
        uiScreenshots = uiRes.screenshotPaths;
        verifySummary += `\n${uiRes.passed ? "✅" : "⚠️"} UI 验收 (\`${project.uiVerifyCommand}\`, exit=${uiRes.exitCode}, 截图 ${uiRes.screenshotPaths.length} 张)`;
      }

      const changes = await this.worktreeOps.inspectWorktreeChanges(worktreePath);
      await this.transport
        .editMessageText(
          progressMsg.messageId,
          `🔍 [${project.name}] 验证全部通过，正在执行独立只读代码审查...`,
        )
        .catch(() => undefined);

      // Independent fresh-context read-only review (NO conversationId, mode="plan")
      const reviewTurn = await this.semaphore.run(() =>
        this.agyRunner.runTurn({
          project,
          prompt: buildIndependentReviewPrompt({
            project,
            specMarkdown: session.latestSpecMarkdown ?? "",
            changedFiles: changes.changedFiles,
            diffStat: changes.diffStat,
          }),
          conversationId: undefined,
          executionMode: "plan",
          workingDir: worktreePath,
          timeoutSec: this.config.agyTurnTimeoutSec,
          idleTimeoutSec: this.config.agyIdleTimeoutSec,
          model: this.config.agyModel,
        }),
      );

      const parsedReview = reviewTurn.ok
        ? parseReviewReply(reviewTurn.response)
        : {
            approved: false,
            summary: `独立审查调用异常：${reviewTurn.error ?? "未知错误"}`,
            findings: ["请人工复核 diff 后再决定是否创建 PR。"],
          };

      if (!uiPassed) {
        parsedReview.approved = false;
        parsedReview.findings = [
          "无头浏览器 UI 验收命令未通过，请结合下方截图复核。",
          ...parsedReview.findings,
        ];
      }

      await this.transport
        .editMessageText(
          progressMsg.messageId,
          `✅ [${project.name}] 隔离开发、测试与独立审查已完成，请验收后决定是否提 PR。`,
        )
        .catch(() => undefined);

      const cardSent = await this.transport.replyCardInThread(
        session.rootMessageId,
        buildDevReviewCard({
          sessionId,
          projectName: project.name,
          branchName,
          changedFiles: changes.changedFiles,
          verifySummary,
          reviewApproved: parsedReview.approved,
          reviewSummary: parsedReview.summary,
          reviewFindings: parsedReview.findings,
        }),
      );

      for (const imgPath of uiScreenshots.slice(0, 4)) {
        await this.transport
          .replyImageInThread(session.rootMessageId, imgPath)
          .catch(() => undefined);
      }

      this.store.updateSession(sessionId, {
        status: "DEV_WAITING_PR",
        worktreePath,
        branchName,
        latestDevSummary: `${parsedReview.summary}\n${verifySummary}`,
        activeCardMessageId: cardSent.messageId,
        updatedAtMs: this.nowMs(),
      });
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.store.updateSession(sessionId, {
        status: prevStatus === "DEV_WAITING_PR" ? "DEV_WAITING_PR" : "PLAN_CONFIRMED",
        updatedAtMs: this.nowMs(),
      });
      await this.transport
        .editMessageText(
          progressMsg.messageId,
          `❌ [${project.name}] 自动开发/测试未通过：${errMsg}`,
        )
        .catch(() => undefined);
      await this.transport
        .replyTextInThread(
          session.rootMessageId,
          `❌ [${project.name}] 自动开发/测试中断：${errMsg}\n\n> 当前隔离 worktree 改动已保留，直接回复 \`/dev\` 或重新点击「🚀 开始自动开发」即可从断点续跑。`,
        )
        .catch(() => undefined);
    }
  }

  private isCardOperatorAllowed(
    actionKind: string,
    operatorId: string,
    session: SessionRecord,
  ): boolean {
    if (!operatorId) return false;
    if (
      actionKind === "confirm_spec" ||
      actionKind === "confirm_plan" ||
      actionKind === "start_dev" ||
      actionKind === "create_pr" ||
      actionKind === "merge_pr" ||
      actionKind === "confirm_release"
    ) {
      if (this.config.allowedUserIds.length > 0) {
        return this.config.allowedUserIds.includes(operatorId);
      }
      return operatorId === session.creatorOpenId;
    }
    return (
      this.config.allowedUserIds.includes(operatorId) ||
      operatorId === session.creatorOpenId
    );
  }

  async handleCardAction(action: ParsedCardAction): Promise<void> {
    const sessionId =
      typeof action.actionValue.sessionId === "string"
        ? action.actionValue.sessionId
        : "";
    const actionKind =
      typeof action.actionValue.action === "string"
        ? action.actionValue.action
        : "";
    if (!sessionId || !actionKind) return;

    const session = this.store.getSession(sessionId);
    if (!session || session.chatId !== action.chatId) {
      return;
    }

    if (!this.isCardOperatorAllowed(actionKind, action.operatorId, session)) {
      await this.transport
        .replyTextInThread(
          session.rootMessageId,
          `⛔ 操作被拒绝：仅授权用户可执行 ${actionKind}。`,
        )
        .catch(() => undefined);
      return;
    }

    if (actionKind === "select_project") {
      const slug = action.option ?? "";
      const project = this.registry.projects[slug];
      if (!project || session.status !== "WAITING_PROJECT") return;

      const updated = this.store.updateSession(sessionId, {
        projectSlug: project.slug,
        executionTarget: project.executionTarget,
        status: "EVALUATING",
        updatedAtMs: this.nowMs(),
      });

      if (updated.pendingInitialMessageJson) {
        const initialMsg = JSON.parse(
          updated.pendingInitialMessageJson,
        ) as ParsedImMessage;
        this.enqueueForSession(sessionId, () =>
          this.executeTurn(sessionId, initialMsg, true),
        );
      }
      return;
    }

    if (actionKind === "close_session") {
      if (
        session.status === "SPEC_CONFIRMED" ||
        session.status === "PLAN_CONFIRMED" ||
        session.status === "PR_CREATED" ||
        session.status === "CLOSED"
      ) {
        return;
      }
      const project =
        session.projectSlug ? this.registry.projects[session.projectSlug] : undefined;
      if (session.worktreePath && project?.repoDir) {
        await this.worktreeOps
          .cleanupWorktree({
            repoDir: project.repoDir,
            worktreePath: session.worktreePath,
          })
          .catch((err) => this.onError(err));
      }
      const projectName = project?.name || session.projectSlug || "未绑定项目";
      this.store.updateSession(sessionId, {
        status: "CLOSED",
        updatedAtMs: this.nowMs(),
      });
      if (action.token) {
        await this.transport
          .updateCardByToken(
            action.token,
            buildClosedSessionCard({
              sessionId,
              projectName,
              closedByOpenId: action.operatorId,
            }),
          )
          .catch((err) => this.onError(err));
      }
      return;
    }

    if (actionKind === "confirm_spec") {
      if (session.status !== "WAITING_FEEDBACK") {
        return;
      }
      if (!session.latestSpecMarkdown?.trim() || !session.projectSlug) {
        await this.transport.replyTextInThread(
          session.rootMessageId,
          "⚠️ 当前尚无已生成的 Spec 草案可锁定，请先补充需求或等待本轮评估完成。",
        );
        return;
      }
      const project = this.registry.projects[session.projectSlug];
      if (!project) return;

      const now = this.nowMs();
      const specContent = session.latestSpecMarkdown.trim() + "\n";
      const specSha256 = crypto
        .createHash("sha256")
        .update(specContent, "utf8")
        .digest("hex");

      const archiveDir = path.join(this.config.runsDir, sessionId);
      await fs.mkdir(archiveDir, { recursive: true });
      const archiveSpecPath = path.join(archiveDir, "spec.md");
      await fs.writeFile(archiveSpecPath, specContent, "utf8");

      let specPath = archiveSpecPath;
      if (project.executionTarget === "local" && project.repoDir) {
        const shortId = sessionId.slice(0, 8);
        const rawSlug =
          session.topicSlug ??
          extractMarkdownHeadingSlug(session.latestSpecMarkdown);
        const slug = sanitizeSlug(rawSlug, shortId);
        const fileName = `${formatDatePrefix(now)}-${slug}-${shortId}.md`;
        const targetDir = path.resolve(project.repoDir, project.specOutputDir);
        await fs.mkdir(targetDir, { recursive: true });
        specPath = path.join(targetDir, fileName);
        await fs.writeFile(specPath, specContent, "utf8");
      }

      this.store.updateSession(sessionId, {
        status: "SPEC_CONFIRMED",
        confirmedSpecPath: specPath,
        confirmedSpecSha256: specSha256,
        updatedAtMs: now,
      });

      if (action.token) {
        try {
          await this.transport.updateCardByToken(
            action.token,
            buildLockedSpecCard({
              sessionId,
              projectName: project.name,
              specPath,
              specSha256,
              agyConversationId: session.agyConversationId,
              confirmedByOpenId: action.operatorId,
            }),
          );
        } catch (err) {
          this.onError(err);
          await this.transport
            .replyTextInThread(
              session.rootMessageId,
              `✅ Spec 已落盘锁定：\`${specPath}\`（卡片原地更新失败，请直接查阅路径）`,
            )
            .catch(() => undefined);
        }
      }

      const handoff: SpecHandoffRecord = {
        sessionId,
        projectSlug: project.slug,
        executionTarget: project.executionTarget,
        repoDir: project.repoDir,
        agyConversationId: session.agyConversationId,
        specPath,
        archiveSpecPath,
        specSha256,
        confirmedByOpenId: action.operatorId,
        confirmedAtMs: now,
      };
      await this.phase2Port.onSpecConfirmed(handoff);
      return;
    }

    if (actionKind === "generate_plan") {
      if (session.status !== "SPEC_CONFIRMED") {
        return;
      }
      this.enqueueForSession(sessionId, () =>
        this.executePlanTurn(sessionId, undefined, true),
      );
      return;
    }

    if (actionKind === "confirm_plan") {
      if (session.status !== "PLAN_WAITING_FEEDBACK") {
        return;
      }
      if (!session.latestPlanMarkdown?.trim() || !session.projectSlug) {
        await this.transport.replyTextInThread(
          session.rootMessageId,
          "⚠️ 当前尚无已生成的开发计划可锁定，请先等待本轮生成完成。",
        );
        return;
      }
      const project = this.registry.projects[session.projectSlug];
      if (!project) return;

      const now = this.nowMs();
      const planContent = session.latestPlanMarkdown.trim() + "\n";
      const planSha256 = crypto
        .createHash("sha256")
        .update(planContent, "utf8")
        .digest("hex");

      const archiveDir = path.join(this.config.runsDir, sessionId);
      await fs.mkdir(archiveDir, { recursive: true });
      const archivePlanPath = path.join(archiveDir, "plan.md");
      await fs.writeFile(archivePlanPath, planContent, "utf8");

      let planPath = archivePlanPath;
      if (project.executionTarget === "local" && project.repoDir) {
        const shortId = sessionId.slice(0, 8);
        const rawSlug =
          session.topicSlug ??
          extractMarkdownHeadingSlug(session.latestPlanMarkdown) ??
          extractMarkdownHeadingSlug(session.latestSpecMarkdown);
        const slug = sanitizeSlug(rawSlug, shortId);
        const fileName = `${formatDatePrefix(now)}-${slug}-${shortId}-plan.md`;
        const targetDir = path.resolve(
          project.repoDir,
          project.planOutputDir ?? "docs/superpowers/plans",
        );
        await fs.mkdir(targetDir, { recursive: true });
        planPath = path.join(targetDir, fileName);
        await fs.writeFile(planPath, planContent, "utf8");
      }

      this.store.updateSession(sessionId, {
        status: "PLAN_CONFIRMED",
        confirmedPlanPath: planPath,
        confirmedPlanSha256: planSha256,
        updatedAtMs: now,
      });

      if (action.token) {
        try {
          await this.transport.updateCardByToken(
            action.token,
            buildLockedPlanCard({
              sessionId,
              projectName: project.name,
              specPath: session.confirmedSpecPath,
              planPath,
              planSha256,
              agyConversationId: session.agyConversationId,
              confirmedByOpenId: action.operatorId,
            }),
          );
        } catch (err) {
          this.onError(err);
          await this.transport
            .replyTextInThread(
              session.rootMessageId,
              `✅ 开发计划已落盘锁定：\`${planPath}\`（卡片原地更新失败，请直接查阅路径）`,
            )
            .catch(() => undefined);
        }
      }

      const planHandoff: PlanHandoffRecord = {
        sessionId,
        projectSlug: project.slug,
        executionTarget: project.executionTarget,
        repoDir: project.repoDir,
        agyConversationId: session.agyConversationId,
        specPath: session.confirmedSpecPath,
        planPath,
        archivePlanPath,
        planSha256,
        confirmedByOpenId: action.operatorId,
        confirmedAtMs: now,
      };
      await this.phase2Port.onPlanConfirmed?.(planHandoff);
      return;
    }

    if (actionKind === "start_dev") {
      if (session.status !== "PLAN_CONFIRMED") {
        return;
      }
      this.enqueueForSession(sessionId, () =>
        this.executeDevPipeline(sessionId),
      );
      return;
    }

    if (actionKind === "confirm_release") {
      if (session.status !== "RELEASE_PENDING" || !session.projectSlug) {
        return;
      }
      const targetEnv = session.topicSlug === "online" ? "online" : "dev";
      this.enqueueForSession(sessionId, () =>
        this.executeReleasePipeline(
          sessionId,
          targetEnv,
          action.operatorId,
          action.token,
        ),
      );
      return;
    }

    if (actionKind === "merge_pr") {
      if (session.status !== "PR_CREATED") {
        return;
      }
      this.enqueueForSession(sessionId, () =>
        this.executeMergePr(sessionId, action.operatorId, action.token),
      );
      return;
    }

    if (actionKind === "create_pr") {
      if (session.status !== "DEV_WAITING_PR") {
        return;
      }
      if (!session.worktreePath || !session.branchName || !session.projectSlug) {
        return;
      }
      const project = this.registry.projects[session.projectSlug];
      if (!project) return;

      const titleSlug =
        session.topicSlug ??
        extractMarkdownHeadingSlug(session.latestSpecMarkdown) ??
        session.branchName;
      const prTitle = `feat: ${titleSlug}`;
      const prBody = [
        `由 \`feishu-agy-bot\` 自动开发并通过验证与独立审查后创建。`,
        session.confirmedSpecPath ? `- Spec: \`${session.confirmedSpecPath}\`` : "",
        session.confirmedPlanPath ? `- Plan: \`${session.confirmedPlanPath}\`` : "",
        session.latestDevSummary ? `\n### 验收摘要\n${session.latestDevSummary}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      try {
        const published = await this.worktreeOps.commitPushAndCreatePr({
          worktreePath: session.worktreePath,
          branchName: session.branchName,
          baseBranch: project.baseBranch ?? "main",
          commitMessage: prTitle,
          prTitle,
          prBody,
        });

        this.store.updateSession(sessionId, {
          status: "PR_CREATED",
          prUrl: published.prUrl,
          updatedAtMs: this.nowMs(),
        });

        if (action.token) {
          try {
            await this.transport.updateCardByToken(
              action.token,
              buildPrCreatedCard({
                sessionId,
                projectName: project.name,
                branchName: session.branchName,
                commitSha: published.commitSha,
                prUrl: published.prUrl,
                specPath: session.confirmedSpecPath,
                planPath: session.confirmedPlanPath,
                confirmedByOpenId: action.operatorId,
              }),
            );
          } catch (err) {
            this.onError(err);
            await this.transport
              .replyTextInThread(
                session.rootMessageId,
                `🎉 PR 已创建：${published.prUrl}（分支 \`${session.branchName}\`）`,
              )
              .catch(() => undefined);
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        await this.transport
          .replyTextInThread(
            session.rootMessageId,
            `❌ 推送或创建 PR 失败：${errMsg}`,
          )
          .catch(() => undefined);
      }
    }
  }

  private async executeMergePr(
    sessionId: string,
    operatorId: string,
    callbackToken?: string,
  ): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session || session.status !== "PR_CREATED" || !session.prUrl || !session.projectSlug) {
      return;
    }
    const project = this.registry.projects[session.projectSlug];
    if (!project || !project.repoDir) return;

    const merger = this.worktreeOps.mergePrAndSyncMain ?? mergePrAndSyncMain;
    try {
      const merged = await merger({
        repoDir: project.repoDir,
        prUrl: session.prUrl,
        baseBranch: project.baseBranch ?? "main",
      });

      this.store.updateSession(sessionId, {
        status: "PR_MERGED",
        updatedAtMs: this.nowMs(),
      });

      if (session.worktreePath) {
        await this.worktreeOps
          .cleanupWorktree({
            repoDir: project.repoDir,
            worktreePath: session.worktreePath,
          })
          .catch(() => undefined);
      }

      const mergedCard = buildPrMergedCard({
        projectName: project.name,
        prUrl: session.prUrl,
        branchName: session.branchName,
        headSha: merged.headSha,
        syncedMain: merged.syncedMain,
        syncWarning: merged.syncWarning,
        confirmedByOpenId: operatorId,
      });

      if (callbackToken) {
        try {
          await this.transport.updateCardByToken(callbackToken, mergedCard);
          return;
        } catch (err) {
          this.onError(err);
        }
      }
      await this.transport.replyCardInThread(session.rootMessageId, mergedCard);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      await this.transport
        .replyTextInThread(
          session.rootMessageId,
          `❌ 合并 PR 失败：${errMsg}`,
        )
        .catch(() => undefined);
    }
  }

  private async tryHandleGlobalSlashCommand(
    msg: ParsedImMessage,
    replyToMessageId: string,
    fallbackProjectSlug?: string,
  ): Promise<boolean> {
    const text = normalizeSlashText(msg.content);
    if (/^\/help(?:\s|$)/i.test(text)) {
      const projectList = Object.values(this.registry.projects)
        .map((p) => `- \`${p.slug}\`（${p.name}）${p.slug === this.registry.defaultProject ? " [默认]" : ""}`)
        .join("\n");
      await this.transport.replyTextInThread(
        replyToMessageId,
        [
          `🤖 **Feishu Antigravity Bot 使用指南**`,
          `- **提需求**：直接发文字/图片/引用/合并转发/飞书文档链接即可启动 Spec 评估（多项目可用 \`#项目slug\` 或 \`/repo slug\` 指定）。`,
          `- **完整链路**：Spec 评估 → 锁定 Spec → \`/plan\` 生成开发计划 → 锁定 Plan → \`/dev\` 隔离分支自动开发 + 门禁测试 + 独立审查 → 确认推送创建 PR。`,
          `- **会话指令**：话题内 \`//\` 开头视为旁白忽略；\`/reopen\` 重新激活已锁定 Spec/Plan；\`/projects\` 查看项目列表。`,
          `- **手动发布**：\`/release dev\` 或 \`/release online\`（仅人工触发 + 二次卡片确认，严格按仓库 \`AGENTS.md\` 执行版本号/Tag/Release Note）。`,
          ``,
          `**已配置项目**：`,
          projectList || "- (无)",
        ].join("\n"),
      );
      return true;
    }

    if (/^\/projects?(?:\s|$)/i.test(text)) {
      const lines = Object.values(this.registry.projects).map(
        (p) =>
          `- \`${p.slug}\` · **${p.name}** (${p.executionTarget}${p.slug === this.registry.defaultProject ? " · 默认" : ""})`,
      );
      await this.transport.replyTextInThread(
        replyToMessageId,
        `**可用项目列表**：\n${lines.join("\n") || "- (无)"}`,
      );
      return true;
    }

    const releaseMatch = text.match(/^\/release\s+(dev|online)(?:\s+([\s\S]*))?$/i);
    if (releaseMatch) {
      await this.handleReleaseRequest(
        msg,
        releaseMatch[1].toLowerCase() as "dev" | "online",
        (releaseMatch[2] ?? "").trim() || undefined,
        replyToMessageId,
        fallbackProjectSlug,
      );
      return true;
    }

    return false;
  }

  private async handleReleaseRequest(
    msg: ParsedImMessage,
    targetEnv: "dev" | "online",
    rawNote?: string,
    replyToMessageId?: string,
    fallbackProjectSlug?: string,
  ): Promise<void> {
    const replyTarget = replyToMessageId ?? msg.messageId;
    if (
      this.config.allowedUserIds.length > 0 &&
      !this.config.allowedUserIds.includes(msg.senderId)
    ) {
      await this.transport
        .replyTextInThread(replyTarget, "⚠️ 仅授权白名单用户可发起发布流程。")
        .catch(() => undefined);
      return;
    }

    const project =
      this.resolveProjectForNewSession(msg) ??
      (fallbackProjectSlug ? this.registry.projects[fallbackProjectSlug] : undefined);
    if (!project) {
      await this.transport
        .replyTextInThread(
          replyTarget,
          "⚠️ 未能确定目标项目，请带上 `#项目slug` 或 `/repo slug`（例如 `/release dev #enterprise-prj-mgmt`）。",
        )
        .catch(() => undefined);
      return;
    }

    if (project.executionTarget !== "local" || !project.repoDir) {
      await this.transport
        .replyTextInThread(
          replyTarget,
          `⚠️ 项目「${project.name}」为云端模式，暂不支持本地手动发布命令。`,
        )
        .catch(() => undefined);
      return;
    }

    const extraNote = rawNote
      ?.replace(/(?:^|\s)(?:\/repo\s+[a-zA-Z0-9._-]+|#[a-zA-Z0-9._-]+)/g, "")
      .trim() || undefined;

    const inspector =
      this.worktreeOps.inspectRepoReleaseContext ?? inspectRepoReleaseContext;
    const ctx = await inspector({ repoDir: project.repoDir });

    const session = this.store.createSession({
      rootMessageId: msg.messageId,
      chatId: msg.chatId,
      chatType: msg.chatType,
      creatorOpenId: msg.senderId,
      projectSlug: project.slug,
      executionTarget: project.executionTarget,
      status: "RELEASE_PENDING",
      nowMs: this.nowMs(),
    });
    this.store.updateSession(session.sessionId, {
      topicSlug: targetEnv,
      latestDevSummary: extraNote,
      updatedAtMs: this.nowMs(),
    });

    const card = buildReleaseConfirmCard({
      sessionId: session.sessionId,
      projectName: project.name,
      targetEnv,
      currentBranch: ctx.currentBranch,
      headSha: ctx.headSha,
      packageVersion: ctx.packageVersion,
      latestTag: ctx.latestTag,
      hasCustomCommand: Boolean(project.releaseCommand),
      extraNote,
    });
    const sent = await this.transport.replyCardInThread(replyTarget, card);
    this.store.updateSession(session.sessionId, {
      activeCardMessageId: sent.messageId,
      updatedAtMs: this.nowMs(),
    });
  }

  private async executeReleasePipeline(
    sessionId: string,
    targetEnv: "dev" | "online",
    operatorId: string,
    callbackToken?: string,
  ): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session || !session.projectSlug) return;
    const project = this.registry.projects[session.projectSlug];
    if (!project || !project.repoDir) return;

    this.store.updateSession(sessionId, {
      status: "RELEASE_RUNNING",
      updatedAtMs: this.nowMs(),
    });

    const progressMsg = await this.transport.replyTextInThread(
      session.rootMessageId,
      `🚀 [${project.name}] 已收到发布确认，正在执行 **${targetEnv}** 发布流程...`,
    );

    try {
      let releaseStatus: "succeeded" | "aborted" | "failed" = "failed";
      let summary = "";

      if (project.releaseCommand) {
        const res = await this.worktreeOps.runVerifyCommands({
          cwd: project.repoDir,
          commands: [`RELEASE_ENV=${targetEnv} ${project.releaseCommand}`],
          timeoutMs: 600_000,
        });
        releaseStatus = res.passed ? "succeeded" : "failed";
        const last = res.results[res.results.length - 1];
        summary = last
          ? `命令：\`${project.releaseCommand}\`（exit=${last.exitCode}）\n\`\`\`\n${last.outputTail.slice(-1500)}\n\`\`\``
          : "发布命令已执行。";
      } else {
        const inspector =
          this.worktreeOps.inspectRepoReleaseContext ?? inspectRepoReleaseContext;
        const ctx = await inspector({ repoDir: project.repoDir });
        let lastEditMs = 0;
        const turn = await this.semaphore.run(() =>
          this.agyRunner.runTurn({
            project,
            prompt: buildReleasePrompt({
              project,
              targetEnv,
              currentVersion: ctx.packageVersion,
              currentBranch: ctx.currentBranch,
              latestTag: ctx.latestTag,
              extraNote: session.latestDevSummary,
            }),
            conversationId: undefined,
            executionMode: "auto",
            workingDir: project.repoDir!,
            timeoutSec: this.config.agyDevTimeoutSec,
            idleTimeoutSec: this.config.agyIdleTimeoutSec,
            model: this.config.agyModel,
            onProgress: (toolName) => {
              const now = this.nowMs();
              if (now - lastEditMs >= this.config.progressEditIntervalMs) {
                lastEditMs = now;
                void this.transport
                  .editMessageText(
                    progressMsg.messageId,
                    `🚀 [${project.name}] 正在执行 ${targetEnv} 发布（最近步骤：${toolName}）...`,
                  )
                  .catch(() => undefined);
              }
            },
          }),
        );
        if (turn.ok) {
          const parsed = parseReleaseReply(turn.response);
          releaseStatus = parsed.status;
          summary = parsed.summary;
        } else {
          releaseStatus = "failed";
          summary = `执行失败：${turn.error ?? "未知错误"}`;
        }
      }

      const ok = releaseStatus === "succeeded";
      this.store.updateSession(sessionId, {
        status: ok ? "RELEASE_DONE" : "FAILED",
        latestDevSummary: summary,
        updatedAtMs: this.nowMs(),
      });

      const progressDoneText =
        releaseStatus === "succeeded"
          ? `✅ [${project.name}] ${targetEnv} 发布执行完成`
          : releaseStatus === "aborted"
            ? `⚠️ [${project.name}] ${targetEnv} 发布已中止（门禁/校验未通过，未执行推送）`
            : `❌ [${project.name}] ${targetEnv} 发布失败`;

      await this.transport
        .editMessageText(progressMsg.messageId, progressDoneText)
        .catch(() => undefined);

      const resultCard = buildReleaseResultCard({
        projectName: project.name,
        targetEnv,
        status: releaseStatus,
        ok,
        summary,
        confirmedByOpenId: operatorId,
      });

      if (callbackToken) {
        try {
          await this.transport.updateCardByToken(callbackToken, resultCard);
          return;
        } catch (err) {
          this.onError(err);
        }
      }
      await this.transport.replyCardInThread(session.rootMessageId, resultCard);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.store.updateSession(sessionId, {
        status: "FAILED",
        updatedAtMs: this.nowMs(),
      });
      await this.transport
        .replyTextInThread(
          session.rootMessageId,
          `❌ [${project.name}] ${targetEnv} 发布异常：${errMsg}`,
        )
        .catch(() => undefined);
    }
  }
}
