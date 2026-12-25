import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgyCliRunner } from "../agy/cli-runner.js";
import {
  buildFollowUpPrompt,
  buildInitialPlanPrompt,
  buildInitialSpecPrompt,
  buildPlanFollowUpPrompt,
  extractMarkdownHeadingSlug,
  parseAgyPlanReply,
  parseAgySpecReply,
} from "../agy/prompt-builder.js";
import type { BotConfig, ProjectConfig, ProjectsRegistry } from "../config.js";
import type { BotStore, SessionRecord } from "../db.js";
import type { ParsedCardAction, ParsedImMessage } from "../feishu/event-parser.js";
import {
  buildClosedSessionCard,
  buildLockedPlanCard,
  buildLockedSpecCard,
  buildPlanReviewCard,
  buildProjectSelectCard,
  buildSpecReviewCard,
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

export interface SessionServiceDeps {
  config: BotConfig;
  registry: ProjectsRegistry;
  store: BotStore;
  transport: FeishuTransport;
  agyRunner: AgyCliRunner;
  phase2Port?: Phase2ExecutorPort;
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

export class SessionService {
  private readonly config: BotConfig;
  private readonly registry: ProjectsRegistry;
  private readonly store: BotStore;
  private readonly transport: FeishuTransport;
  private readonly agyRunner: AgyCliRunner;
  private readonly phase2Port: Phase2ExecutorPort;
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
    const trimmed = msg.content.trim();
    if (trimmed.startsWith("//")) {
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

    if (
      session.status === "SPEC_CONFIRMED" ||
      session.status === "PLAN_CONFIRMED" ||
      session.status === "CLOSED"
    ) {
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

  private isCardOperatorAllowed(
    actionKind: string,
    operatorId: string,
    session: SessionRecord,
  ): boolean {
    if (!operatorId) return false;
    if (actionKind === "confirm_spec" || actionKind === "confirm_plan") {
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
        session.status === "CLOSED"
      ) {
        return;
      }
      const projectName =
        (session.projectSlug && this.registry.projects[session.projectSlug]?.name) ||
        session.projectSlug ||
        "未绑定项目";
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
    }
  }
}
