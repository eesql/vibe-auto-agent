import { redactSecrets } from "../security/secret-redactor.js";
import type { CanaryReport } from "../spark/canary-watch.js";
import { HONEST_ROLLBACK_SCOPE_LABEL } from "../spark/rollback.js";

export type HitlCardKind =
  | "G1"
  | "G2"
  | "G3"
  | "G4"
  | "AUTH_QR"
  | "HEAVY_ESCALATION"
  | "DELIVERED";

export type CardTemplateColor = "blue" | "orange" | "red" | "green";

export interface HitlCardPayload {
  taskId: string;
  appName: string;
  summary: string;
  docUrl?: string;
  specUrl?: string;
  planUrl?: string;
  previewUrl?: string;
  qrUrl?: string;
  commitId?: string;
  issuedAtMs?: number;
}

export interface FeishuCardAction {
  tag: "button";
  text: { tag: "plain_text"; content: string };
  type: "primary" | "danger" | "default";
  value?: Record<string, unknown>;
  url?: string;
}

export interface FeishuCardJson {
  config: { wide_screen_mode: boolean };
  header: {
    template: CardTemplateColor;
    title: { tag: "plain_text"; content: string };
  };
  elements: Array<Record<string, unknown>>;
  summaryText: string;
}

const MAX_SUMMARY_WORDS = 100;

const CARD_META: Record<
  HitlCardKind,
  { template: CardTemplateColor; label: string }
> = {
  G1: { template: "blue", label: "G1 Spec 确认" },
  G2: { template: "orange", label: "G2 Plan / DDL 审批 (Eric)" },
  G3: { template: "blue", label: "G3 本地预览验收" },
  G4: { template: "orange", label: "G4 线上发布审批 (Eric)" },
  AUTH_QR: { template: "orange", label: "身份授权提醒" },
  HEAVY_ESCALATION: { template: "red", label: "重型需求熔断转人工" },
  DELIVERED: { template: "green", label: "发布完成" },
};

/**
 * Counts words in a card summary (space-delimited words + individual CJK characters).
 */
export function countSummaryWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const tokens = trimmed.match(/[\u4e00-\u9fff]|[A-Za-z0-9_.-]+/g);
  return tokens ? tokens.length : 0;
}

/**
 * Truncates a summary so its word count never exceeds `maxWords` (default 100).
 */
export function truncateSummary(
  text: string,
  maxWords = MAX_SUMMARY_WORDS,
): string {
  const trimmed = text.trim();
  if (countSummaryWords(trimmed) <= maxWords) {
    return trimmed;
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length > maxWords) {
    return `${parts.slice(0, maxWords - 1).join(" ")}...`;
  }

  // Handle dense CJK text without spaces
  const chars = Array.from(trimmed);
  let count = 0;
  let cutIndex = chars.length;
  for (let i = 0; i < chars.length; i += 1) {
    if (/[\u4e00-\u9fff]|[A-Za-z0-9_.-]/.test(chars[i])) {
      count += 1;
    }
    if (count >= maxWords - 1) {
      cutIndex = i + 1;
      break;
    }
  }
  return `${chars.slice(0, cutIndex).join("").trimEnd()}...`;
}

/**
 * Builds a Feishu interactive card with a <=100-word summary body and status color template.
 */
export function buildHitlCard(
  kind: HitlCardKind,
  payload: HitlCardPayload,
): FeishuCardJson {
  const meta = CARD_META[kind];
  const summaryText = truncateSummary(payload.summary, MAX_SUMMARY_WORDS);
  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: `**应用**: ${payload.appName}\n**摘要**: ${summaryText}`,
    },
  ];

  if (kind === "G4") {
    const commitNote = payload.commitId ? ` | Commit: \`${payload.commitId}\`` : "";
    elements.push({
      tag: "note",
      elements: [
        {
          tag: "plain_text",
          content: `请在 30分钟 内完成审批，超时或代码变更需重新确认。${commitNote}`,
        },
      ],
    });
  }

  const links: string[] = [];
  if (payload.docUrl) links.push(`[文档](${payload.docUrl})`);
  if (payload.specUrl) links.push(`[Spec](${payload.specUrl})`);
  if (payload.planUrl) links.push(`[Plan](${payload.planUrl})`);
  if (payload.previewUrl) links.push(`[预览](${payload.previewUrl})`);
  if (payload.qrUrl) links.push(`[授权链接](${payload.qrUrl})`);
  if (links.length > 0) {
    elements.push({
      tag: "markdown",
      content: `**详情链接**: ${links.join(" · ")}`,
    });
  }

  if (kind === "G1" || kind === "G2" || kind === "G3" || kind === "G4") {
    const actions: FeishuCardAction[] = [
      {
        tag: "button",
        text: { tag: "plain_text", content: "确认通过" },
        type: "primary",
        value: {
          taskId: payload.taskId,
          gate: kind,
          action: "approve",
          ...(payload.commitId ? { commitId: payload.commitId } : {}),
          ...(payload.issuedAtMs !== undefined
            ? { cardIssuedAtMs: payload.issuedAtMs }
            : {}),
        },
      },
      {
        tag: "button",
        text: { tag: "plain_text", content: "驳回修改" },
        type: "danger",
        value: {
          taskId: payload.taskId,
          gate: kind,
          action: "reject",
          ...(payload.commitId ? { commitId: payload.commitId } : {}),
        },
      },
    ];
    elements.push({
      tag: "action",
      actions,
    });
  }

  return {
    config: { wide_screen_mode: true },
    header: {
      template: meta.template,
      title: {
        tag: "plain_text",
        content: `[${payload.taskId}] ${meta.label}`,
      },
    },
    elements,
    summaryText,
  };
}

export interface CanaryAlertCardParams {
  taskId: string;
  appId: string;
  appName: string;
  failedReleaseId: string;
  lastGoodReleaseId: string;
  lastGoodCommitId: string;
  intentHash: string;
  issuedAtMs: number;
  report: CanaryReport;
}

/**
 * Builds an Eric-only Canary alert card with honest rollback scope labeling
 * and a 30-minute TTL forward-revert approval button bound to `intentHash`.
 */
export function buildCanaryAlertCard(
  params: CanaryAlertCardParams,
): FeishuCardJson {
  const rawSummary = `T+${params.report.windowMinutes}m 巡检异常（${params.report.breachedThresholds.join(", ")}）。故障版 ${params.failedReleaseId}，建议前滚回滚至 ${params.lastGoodReleaseId}（${params.lastGoodCommitId}）。`;
  const summaryText = truncateSummary(redactSecrets(rawSummary), MAX_SUMMARY_WORDS);

  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: `**应用**: ${params.appName} (\`${params.appId}\`)\n**摘要**: ${summaryText}`,
    },
    {
      tag: "note",
      elements: [
        {
          tag: "plain_text",
          content: `回滚边界（仅 Eric 可点，30 分钟有效）：${HONEST_ROLLBACK_SCOPE_LABEL.note}`,
        },
      ],
    },
    {
      tag: "action",
      actions: [
        {
          tag: "button",
          text: { tag: "plain_text", content: "确认执行前滚回滚" },
          type: "danger",
          value: {
            taskId: params.taskId,
            appId: params.appId,
            gate: "G4",
            action: "rollback_approve",
            failedReleaseId: params.failedReleaseId,
            lastGoodReleaseId: params.lastGoodReleaseId,
            lastGoodCommitId: params.lastGoodCommitId,
            intentHash: params.intentHash,
            cardIssuedAtMs: params.issuedAtMs,
          },
        },
      ],
    },
  ];

  return {
    config: { wide_screen_mode: true },
    header: {
      template: "red",
      title: {
        tag: "plain_text",
        content: `[${params.taskId}] Canary 巡检告警 (Eric)`,
      },
    },
    elements,
    summaryText,
  };
}
