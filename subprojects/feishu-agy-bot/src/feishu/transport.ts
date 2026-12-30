import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { ExecutionTarget, ProjectConfig } from "../config.js";

export interface CliExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CliExecFn = (
  bin: string,
  args: string[],
  opts?: { cwd?: string },
) => Promise<CliExecResult>;

export interface FeishuCard20 {
  schema: "2.0";
  config?: Record<string, unknown>;
  header: Record<string, unknown>;
  body: {
    elements: Array<Record<string, unknown>>;
  };
}

export interface FeishuTransportOptions {
  larkBin?: string;
  execFn?: CliExecFn;
  cwd?: string;
}

const DEFAULT_MAX_RESOURCE_BYTES = 10 * 1024 * 1024;
export const CARD_PREVIEW_MAX_BYTES = 20_000;

export function splitMarkdownChunks(markdown: string, maxBytes = 10_000, maxChunks = 4): string[] {
  const trimmed = markdown.trim();
  if (!trimmed) return [];
  if (Buffer.byteLength(trimmed, "utf8") <= maxBytes) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;
  while (remaining.length > 0 && chunks.length < maxChunks) {
    if (Buffer.byteLength(remaining, "utf8") <= maxBytes) {
      chunks.push(remaining.trim());
      remaining = "";
      break;
    }
    const { text: slice } = truncateUtf8Bytes(remaining, maxBytes);
    let cutIdx = slice.lastIndexOf("\n\n");
    if (cutIdx < Math.floor(slice.length * 0.4)) {
      cutIdx = slice.lastIndexOf("\n");
    }
    if (cutIdx < Math.floor(slice.length * 0.2)) {
      cutIdx = slice.length;
    }
    chunks.push(remaining.slice(0, cutIdx).trim());
    remaining = remaining.slice(cutIdx).trim();
  }
  if (remaining.length > 0 && chunks.length > 0) {
    chunks[chunks.length - 1] += "\n\n> *(后续内容过长已省略，锁定后将落盘完整 Markdown 文件)*";
  }
  return chunks.filter(Boolean);
}

const defaultExecFn: CliExecFn = (bin, args, opts) =>
  new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd: opts?.cwd,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
          LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const code =
            typeof (err as { code?: unknown }).code === "number"
              ? ((err as { code: number }).code)
              : 1;
          resolve({
            exitCode: code,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? err.message),
          });
          return;
        }
        resolve({
          exitCode: 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });

function truncateUtf8Bytes(input: string, maxBytes: number): {
  text: string;
  truncated: boolean;
} {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) {
    return { text: input, truncated: false };
  }
  const buf = Buffer.from(input, "utf8");
  let end = maxBytes;
  // Back up if we split a multi-byte UTF-8 continuation byte (10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString("utf8"),
    truncated: true,
  };
}

export class FeishuTransport {
  private readonly larkBin: string;
  private readonly execFn: CliExecFn;
  private readonly cwd?: string;

  constructor(opts: FeishuTransportOptions = {}) {
    this.larkBin = opts.larkBin ?? "lark-cli";
    this.execFn = opts.execFn ?? defaultExecFn;
    this.cwd = opts.cwd;
  }

  async runLark<T = Record<string, unknown>>(
    args: string[],
    identity: "bot" | "user",
  ): Promise<T> {
    const fullArgs = [...args, "--as", identity, "--json"];
    const res = await this.execFn(this.larkBin, fullArgs, { cwd: this.cwd });

    let parsed: Record<string, unknown> | undefined;
    try {
      const val = JSON.parse(res.stdout.trim()) as unknown;
      if (val && typeof val === "object" && !Array.isArray(val)) {
        parsed = val as Record<string, unknown>;
      }
    } catch {
      parsed = undefined;
    }

    if (res.exitCode !== 0 || (parsed && parsed.ok === false)) {
      const errObj =
        parsed && parsed.error && typeof parsed.error === "object"
          ? (parsed.error as Record<string, unknown>)
          : undefined;
      const errMsg =
        (typeof errObj?.message === "string" && errObj.message) ||
        res.stderr.trim() ||
        res.stdout.trim() ||
        `lark-cli exited with code ${res.exitCode}`;
      throw new Error(`lark-cli failed (${args.slice(0, 2).join(" ")}): ${errMsg}`);
    }

    if (!parsed) {
      throw new Error(
        `lark-cli returned non-JSON output for ${args.slice(0, 2).join(" ")}`,
      );
    }

    if (parsed.ok !== true) {
      throw new Error(
        `lark-cli response missing ok=true for ${args.slice(0, 2).join(" ")}`,
      );
    }

    return (parsed.data ?? parsed) as T;
  }

  async replyTextInThread(
    messageId: string,
    text: string,
  ): Promise<{ messageId: string }> {
    const data = await this.runLark<{ message_id?: string }>(
      [
        "im",
        "+messages-reply",
        "--message-id",
        messageId,
        "--reply-in-thread",
        "--text",
        text,
      ],
      "bot",
    );
    return { messageId: data.message_id ?? "" };
  }

  async replyCardInThread(
    messageId: string,
    card: FeishuCard20,
  ): Promise<{ messageId: string }> {
    const data = await this.runLark<{ message_id?: string }>(
      [
        "im",
        "+messages-reply",
        "--message-id",
        messageId,
        "--reply-in-thread",
        "--msg-type",
        "interactive",
        "--content",
        JSON.stringify(card),
      ],
      "bot",
    );
    return { messageId: data.message_id ?? "" };
  }

  async replyImageInThread(
    messageId: string,
    imagePath: string,
  ): Promise<{ messageId: string }> {
    const resolved = path.resolve(imagePath);
    const dir = path.dirname(resolved);
    const file = path.basename(resolved);
    const res = await this.execFn(
      this.larkBin,
      [
        "im",
        "+messages-reply",
        "--message-id",
        messageId,
        "--reply-in-thread",
        "--image",
        file,
        "--as",
        "bot",
        "--json",
      ],
      { cwd: dir },
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `lark-cli replyImageInThread failed: ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    try {
      const parsed = JSON.parse(res.stdout.trim()) as {
        ok?: boolean;
        data?: { message_id?: string };
        message_id?: string;
      };
      return { messageId: parsed.data?.message_id ?? parsed.message_id ?? "" };
    } catch {
      return { messageId: "" };
    }
  }

  async editMessageText(messageId: string, text: string): Promise<void> {
    if (!messageId) return;
    await this.runLark(
      ["im", "+messages-edit", "--message-id", messageId, "--text", text],
      "bot",
    );
  }

  async updateCardByToken(token: string, card: FeishuCard20): Promise<void> {
    if (!token) {
      throw new Error("updateCardByToken requires a non-empty callback token");
    }
    await this.runLark(
      [
        "api",
        "POST",
        "/open-apis/interactive/v1/card/update",
        "--data",
        JSON.stringify({ token, card }),
      ],
      "bot",
    );
  }

  async fetchMessagesMget(
    messageIds: string[],
    identity: "bot" | "user" = "bot",
  ): Promise<Array<Record<string, unknown>>> {
    if (messageIds.length === 0) return [];
    const data = await this.runLark<{
      messages?: Array<Record<string, unknown>>;
    }>(
      [
        "im",
        "+messages-mget",
        "--message-ids",
        messageIds.join(","),
        "--no-reactions",
        "--format",
        "json",
      ],
      identity,
    );
    return Array.isArray(data.messages) ? data.messages : [];
  }

  async fetchRawMessage(messageId: string): Promise<Record<string, unknown>> {
    return this.runLark<Record<string, unknown>>(
      ["api", "GET", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`],
      "bot",
    );
  }

  async downloadResource(opts: {
    messageId: string;
    fileKey: string;
    type: "image" | "file";
    outputPath: string;
    allowedBaseDir?: string;
    maxBytes?: number;
  }): Promise<{ sizeBytes: number }> {
    const resolvedOut = path.resolve(opts.outputPath);
    if (opts.allowedBaseDir) {
      const resolvedBase = path.resolve(opts.allowedBaseDir);
      if (!resolvedOut.startsWith(resolvedBase + path.sep)) {
        throw new Error(
          `Resource output path "${opts.outputPath}" escapes allowed directory (path traversal rejected)`,
        );
      }
    }

    await fs.mkdir(path.dirname(resolvedOut), { recursive: true });
    await this.runLark(
      [
        "im",
        "+messages-resources-download",
        "--message-id",
        opts.messageId,
        "--file-key",
        opts.fileKey,
        "--type",
        opts.type,
        "--output",
        resolvedOut,
      ],
      "bot",
    );

    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_RESOURCE_BYTES;
    const stat = await fs.stat(resolvedOut);
    if (stat.size > maxBytes) {
      await fs.rm(resolvedOut, { force: true });
      throw new Error(
        `Downloaded resource "${path.basename(resolvedOut)}" exceeds max size (${stat.size} > ${maxBytes} bytes)`,
      );
    }

    return { sizeBytes: stat.size };
  }
}

export function buildProjectSelectCard(opts: {
  sessionId: string;
  projects: ProjectConfig[];
  previewText: string;
}): FeishuCard20 {
  const preview = truncateUtf8Bytes(opts.previewText, 400).text;
  const options = opts.projects.map((p) => ({
    text: {
      tag: "plain_text",
      content: `${p.name} (${p.executionTarget === "remote" ? "云端" : "本地"})`,
    },
    value: p.slug,
  }));

  return {
    schema: "2.0",
    config: { width_mode: "fill" },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "选择目标代码仓库开始 Spec 评估" },
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: `**已收到需求输入**：\n> ${preview.replace(/\n/g, "\n> ")}`,
        },
        {
          tag: "select_static",
          name: "project_select",
          placeholder: { tag: "plain_text", content: "请选择目标项目..." },
          behaviors: [
            {
              type: "callback",
              value: { sessionId: opts.sessionId, action: "select_project" },
            },
          ],
          options,
        },
      ],
    },
  };
}

export function buildSpecReviewCard(opts: {
  sessionId: string;
  projectName: string;
  executionTarget: ExecutionTarget;
  summaryMarkdown: string;
  specMarkdown: string;
  agyConversationId?: string;
  warnings?: string[];
}): FeishuCard20 {
  const targetLabel = opts.executionTarget === "remote" ? "云端 Remote Agent" : "本机/云主机 Local";
  const cappedWarnings = (opts.warnings ?? [])
    .slice(0, 5)
    .map((w) => truncateUtf8Bytes(w, 280).text);
  const moreWarningsNote =
    opts.warnings && opts.warnings.length > 5
      ? `\n> - ...另有 ${opts.warnings.length - 5} 条提示已省略`
      : "";
  const warningsBlock =
    cappedWarnings.length > 0
      ? `\n\n> ⚠️ **注意事项**：\n${cappedWarnings.map((w) => `> - ${w}`).join("\n")}${moreWarningsNote}`
      : "";

  const truncatedSummary = truncateUtf8Bytes(opts.summaryMarkdown, 4_000);
  const convHint = opts.agyConversationId
    ? `\n\n会话 ID：\`${opts.agyConversationId}\`（直接在本话题回复可继续修订；\`//\` 开头视为旁白忽略）`
    : "\n\n直接在本话题回复可继续修订；`//` 开头视为旁白忽略。";

  const makeCard = (specByteBudget: number): FeishuCard20 => {
    const truncatedSpec = truncateUtf8Bytes(opts.specMarkdown, specByteBudget);
    const specSection = opts.specMarkdown.trim()
      ? `\n\n---\n**最新 Spec 草案预览**：\n${truncatedSpec.text}${
          truncatedSpec.truncated
            ? "\n\n> *(卡片预览已截断，完整内容已分段补发在下方回复中；确认锁定后将落盘完整 Markdown)*"
            : ""
        }`
      : "";

    return {
      schema: "2.0",
      config: { width_mode: "fill" },
      header: {
        template: "indigo",
        title: {
          tag: "plain_text",
          content: `[Spec 评估] ${opts.projectName} · ${targetLabel}`,
        },
      },
      body: {
        elements: [
          {
            tag: "markdown",
            content: `${truncatedSummary.text}${warningsBlock}${specSection}${convHint}`,
          },
          {
            tag: "column_set",
            flex_mode: "none",
            columns: [
              {
                tag: "column",
                width: "auto",
                elements: [
                  {
                    tag: "button",
                    type: "primary",
                    text: { tag: "plain_text", content: "✅ 确认锁定 Spec" },
                    behaviors: [
                      {
                        type: "callback",
                        value: { sessionId: opts.sessionId, action: "confirm_spec" },
                      },
                    ],
                  },
                ],
              },
              {
                tag: "column",
                width: "auto",
                elements: [
                  {
                    tag: "button",
                    type: "default",
                    text: { tag: "plain_text", content: "🗑️ 关闭会话" },
                    behaviors: [
                      {
                        type: "callback",
                        value: { sessionId: opts.sessionId, action: "close_session" },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    };
  };

  let budget = CARD_PREVIEW_MAX_BYTES;
  let card = makeCard(budget);
  while (
    Buffer.byteLength(JSON.stringify(card), "utf8") >= 26_000 &&
    budget > 1_000
  ) {
    budget = Math.floor(budget * 0.6);
    card = makeCard(budget);
  }
  return card;
}

export function buildLockedSpecCard(opts: {
  sessionId: string;
  projectName: string;
  specPath: string;
  specSha256: string;
  agyConversationId?: string;
  confirmedByOpenId: string;
}): FeishuCard20 {
  const resumeLine = opts.agyConversationId
    ? `\n- **接力续跑命令**：\`agy -r ${opts.agyConversationId}\``
    : "";
  return {
    schema: "2.0",
    config: { width_mode: "fill" },
    header: {
      template: "green",
      title: { tag: "plain_text", content: `✅ Spec 已锁定 · ${opts.projectName}` },
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: [
            `- **落盘路径**：\`${opts.specPath}\``,
            `- **SHA-256**：\`${opts.specSha256.slice(0, 12)}\``,
            `- **确认人**：\`${opts.confirmedByOpenId}\`${resumeLine}`,
            `- **重新修订**：在话题内发送 \`/reopen\` 可重新激活修订；或点击下方按钮直接生成开发计划。`,
          ].join("\n"),
        },
        {
          tag: "column_set",
          flex_mode: "none",
          columns: [
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  type: "primary",
                  text: { tag: "plain_text", content: "📋 生成开发计划" },
                  behaviors: [
                    {
                      type: "callback",
                      value: { sessionId: opts.sessionId, action: "generate_plan" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

export function buildPlanReviewCard(opts: {
  sessionId: string;
  projectName: string;
  executionTarget: ExecutionTarget;
  summaryMarkdown: string;
  planMarkdown: string;
  agyConversationId?: string;
  warnings?: string[];
}): FeishuCard20 {
  const targetLabel = opts.executionTarget === "remote" ? "云端 Remote Agent" : "本机/云主机 Local";
  const cappedWarnings = (opts.warnings ?? [])
    .slice(0, 5)
    .map((w) => truncateUtf8Bytes(w, 280).text);
  const warningsBlock =
    cappedWarnings.length > 0
      ? `\n\n> ⚠️ **注意事项**：\n${cappedWarnings.map((w) => `> - ${w}`).join("\n")}`
      : "";

  const truncatedSummary = truncateUtf8Bytes(opts.summaryMarkdown, 4_000);
  const convHint = opts.agyConversationId
    ? `\n\n会话 ID：\`${opts.agyConversationId}\`（直接在本话题回复可继续调整计划；\`//\` 开头视为旁白忽略）`
    : "\n\n直接在本话题回复可继续调整计划；`//` 开头视为旁白忽略。";

  const makeCard = (planByteBudget: number): FeishuCard20 => {
    const truncatedPlan = truncateUtf8Bytes(opts.planMarkdown, planByteBudget);
    const planSection = opts.planMarkdown.trim()
      ? `\n\n---\n**最新开发计划预览**：\n${truncatedPlan.text}${
          truncatedPlan.truncated
            ? "\n\n> *(卡片预览已截断，完整内容已分段补发在下方回复中；确认锁定后将落盘完整 Markdown)*"
            : ""
        }`
      : "";

    return {
      schema: "2.0",
      config: { width_mode: "fill" },
      header: {
        template: "wathet",
        title: {
          tag: "plain_text",
          content: `[开发计划] ${opts.projectName} · ${targetLabel}`,
        },
      },
      body: {
        elements: [
          {
            tag: "markdown",
            content: `${truncatedSummary.text}${warningsBlock}${planSection}${convHint}`,
          },
          {
            tag: "column_set",
            flex_mode: "none",
            columns: [
              {
                tag: "column",
                width: "auto",
                elements: [
                  {
                    tag: "button",
                    type: "primary",
                    text: { tag: "plain_text", content: "✅ 确认锁定 Plan" },
                    behaviors: [
                      {
                        type: "callback",
                        value: { sessionId: opts.sessionId, action: "confirm_plan" },
                      },
                    ],
                  },
                ],
              },
              {
                tag: "column",
                width: "auto",
                elements: [
                  {
                    tag: "button",
                    type: "default",
                    text: { tag: "plain_text", content: "🗑️ 关闭会话" },
                    behaviors: [
                      {
                        type: "callback",
                        value: { sessionId: opts.sessionId, action: "close_session" },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    };
  };

  let budget = CARD_PREVIEW_MAX_BYTES;
  let card = makeCard(budget);
  while (
    Buffer.byteLength(JSON.stringify(card), "utf8") >= 26_000 &&
    budget > 1_000
  ) {
    budget = Math.floor(budget * 0.6);
    card = makeCard(budget);
  }
  return card;
}

export function buildLockedPlanCard(opts: {
  sessionId: string;
  projectName: string;
  specPath?: string;
  planPath: string;
  planSha256: string;
  agyConversationId?: string;
  confirmedByOpenId: string;
}): FeishuCard20 {
  const specLine = opts.specPath ? `\n- **Spec 路径**：\`${opts.specPath}\`` : "";
  const resumeLine = opts.agyConversationId
    ? `\n- **接力执行命令**：\`agy -r ${opts.agyConversationId}\``
    : "";
  return {
    schema: "2.0",
    config: { width_mode: "fill" },
    header: {
      template: "green",
      title: { tag: "plain_text", content: `✅ 开发计划已锁定 · ${opts.projectName}` },
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: [
            `- **Plan 路径**：\`${opts.planPath}\`${specLine}`,
            `- **Plan SHA-256**：\`${opts.planSha256.slice(0, 12)}\``,
            `- **确认人**：\`${opts.confirmedByOpenId}\`${resumeLine}`,
            `- **重新修订**：在话题内发送 \`/reopen\` 可重新激活修订；或点击下方按钮进入隔离分支自动开发与测试。`,
          ].join("\n"),
        },
        {
          tag: "column_set",
          flex_mode: "none",
          columns: [
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  type: "primary",
                  text: { tag: "plain_text", content: "🚀 开始自动开发与测试" },
                  behaviors: [
                    {
                      type: "callback",
                      value: { sessionId: opts.sessionId, action: "start_dev" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

export function buildDevReviewCard(opts: {
  sessionId: string;
  projectName: string;
  branchName: string;
  changedFiles: string[];
  verifySummary: string;
  reviewApproved: boolean;
  reviewSummary: string;
  reviewFindings: string[];
}): FeishuCard20 {
  const filesPreview =
    opts.changedFiles.length > 0
      ? opts.changedFiles
          .slice(0, 20)
          .map((f) => `- \`${f}\``)
          .join("\n") +
        (opts.changedFiles.length > 20
          ? `\n- ...共 ${opts.changedFiles.length} 个文件`
          : "")
      : "- (无改动文件)";

  const reviewIcon = opts.reviewApproved ? "✅ 通过" : "⚠️ 需关注";
  const findingsBlock =
    opts.reviewFindings.length > 0
      ? `\n\n**审查发现**：\n${opts.reviewFindings
          .slice(0, 6)
          .map((f) => `- ${truncateUtf8Bytes(f, 240).text}`)
          .join("\n")}`
      : "";

  const content = truncateUtf8Bytes(
    [
      `- **隔离分支**：\`${opts.branchName}\``,
      `- **独立审查**：${reviewIcon} — ${opts.reviewSummary}`,
      ``,
      `**验证命令结果**：\n${opts.verifySummary || "- (未配置 verifyCommands)"}`,
      ``,
      `**改动文件**：\n${filesPreview}${findingsBlock}`,
      ``,
      `确认无误后点击下方按钮推送分支并创建 PR（绝不直接推送/合并 \`main\`）；如需调整代码，可直接在话题回复继续修订。`,
    ].join("\n"),
    18_000,
  ).text;

  return {
    schema: "2.0",
    config: { width_mode: "fill" },
    header: {
      template: opts.reviewApproved ? "turquoise" : "orange",
      title: {
        tag: "plain_text",
        content: `[开发验收] ${opts.projectName} · ${opts.branchName}`,
      },
    },
    body: {
      elements: [
        { tag: "markdown", content },
        {
          tag: "column_set",
          flex_mode: "none",
          columns: [
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  type: "primary",
                  text: { tag: "plain_text", content: "📤 推送并创建 PR" },
                  behaviors: [
                    {
                      type: "callback",
                      value: { sessionId: opts.sessionId, action: "create_pr" },
                    },
                  ],
                },
              ],
            },
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  type: "default",
                  text: { tag: "plain_text", content: "🗑️ 关闭并清理 Worktree" },
                  behaviors: [
                    {
                      type: "callback",
                      value: { sessionId: opts.sessionId, action: "close_session" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

export function buildPrCreatedCard(opts: {
  sessionId: string;
  projectName: string;
  branchName: string;
  commitSha: string;
  prUrl: string;
  specPath?: string;
  planPath?: string;
  confirmedByOpenId: string;
}): FeishuCard20 {
  const lines = [
    `- **Pull Request**：${opts.prUrl}`,
    `- **分支 / Commit**：\`${opts.branchName}\` (\`${opts.commitSha.slice(0, 8)}\`)`,
    opts.specPath ? `- **Spec**：\`${opts.specPath}\`` : undefined,
    opts.planPath ? `- **Plan**：\`${opts.planPath}\`` : undefined,
    `- **操作人**：\`${opts.confirmedByOpenId}\``,
  ].filter(Boolean);

  return {
    schema: "2.0",
    config: { width_mode: "fill" },
    header: {
      template: "green",
      title: { tag: "plain_text", content: `🎉 PR 已创建 · ${opts.projectName}` },
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: `${lines.join("\n")}\n\n确认 Review 无误后可直接点击下方按钮合并 PR 并同步主干，随后可发 \`/release dev\`。`,
        },
        {
          tag: "column_set",
          flex_mode: "none",
          columns: [
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  type: "primary",
                  text: { tag: "plain_text", content: "🔀 确认合并 PR" },
                  behaviors: [
                    {
                      type: "callback",
                      value: { sessionId: opts.sessionId, action: "merge_pr" },
                    },
                  ],
                },
              ],
            },
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  type: "default",
                  text: { tag: "plain_text", content: "🗑️ 关闭并清理" },
                  behaviors: [
                    {
                      type: "callback",
                      value: { sessionId: opts.sessionId, action: "close_session" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

export function buildPrMergedCard(opts: {
  projectName: string;
  prUrl: string;
  branchName?: string;
  headSha: string;
  syncedMain: boolean;
  syncWarning?: string;
  confirmedByOpenId: string;
}): FeishuCard20 {
  const lines = [
    `- **Pull Request**：${opts.prUrl}（已合并并删除远端分支）`,
    opts.branchName ? `- **来源分支**：\`${opts.branchName}\`` : undefined,
    `- **主干状态**：${opts.syncedMain ? `✅ 已同步至 \`${opts.headSha}\`` : `⚠️ 未自动同步（当前 \`${opts.headSha}\`）`}`,
    opts.syncWarning ? `- **提示**：${opts.syncWarning}` : undefined,
    `- **操作人**：\`${opts.confirmedByOpenId}\``,
    ``,
    `下一步可在当前话题直接发送 \`/release dev\` 进行内测发布。`,
  ].filter(Boolean);

  return {
    schema: "2.0",
    config: { width_mode: "fill" },
    header: {
      template: "green",
      title: { tag: "plain_text", content: `✅ PR 已合并 · ${opts.projectName}` },
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: lines.join("\n"),
        },
      ],
    },
  };
}

export function buildReleaseConfirmCard(opts: {
  sessionId: string;
  projectName: string;
  targetEnv: "dev" | "online";
  currentBranch: string;
  headSha: string;
  packageVersion?: string;
  latestTag?: string;
  hasCustomCommand: boolean;
  extraNote?: string;
}): FeishuCard20 {
  const envLabel = opts.targetEnv === "online" ? "正式环境 (online)" : "内测环境 (dev)";
  const lines = [
    `- **目标项目**：${opts.projectName}`,
    `- **发布环境**：\`${opts.targetEnv}\`（${envLabel}）`,
    `- **当前分支 / Commit**：\`${opts.currentBranch}\` (\`${opts.headSha}\`)`,
    opts.packageVersion ? `- **当前 package.json 版本**：\`${opts.packageVersion}\`` : undefined,
    opts.latestTag ? `- **最新 Git Tag**：\`${opts.latestTag}\`` : undefined,
    `- **执行方式**：${opts.hasCustomCommand ? "项目自定义 `releaseCommand`" : "由 Antigravity 严格按仓库 `AGENTS.md` 发布与 Release Note 规范执行"}`,
    opts.extraNote ? `- **发布备注**：${truncateUtf8Bytes(opts.extraNote, 300).text}` : undefined,
    ``,
    `> ⚠️ 请确认发布环境与代码状态无误后再点击确认；绝不执行 \`git push --force\`。`,
  ].filter((x): x is string => x !== undefined);

  return {
    schema: "2.0",
    config: { width_mode: "fill" },
    header: {
      template: opts.targetEnv === "online" ? "red" : "orange",
      title: {
        tag: "plain_text",
        content: `[发布确认] ${opts.projectName} · ${opts.targetEnv.toUpperCase()}`,
      },
    },
    body: {
      elements: [
        { tag: "markdown", content: lines.join("\n") },
        {
          tag: "column_set",
          flex_mode: "none",
          columns: [
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  type: opts.targetEnv === "online" ? "danger" : "primary",
                  text: {
                    tag: "plain_text",
                    content: `🚀 确认执行 ${opts.targetEnv} 发布`,
                  },
                  behaviors: [
                    {
                      type: "callback",
                      value: { sessionId: opts.sessionId, action: "confirm_release" },
                    },
                  ],
                },
              ],
            },
            {
              tag: "column",
              width: "auto",
              elements: [
                {
                  tag: "button",
                  type: "default",
                  text: { tag: "plain_text", content: "🗑️ 取消发布" },
                  behaviors: [
                    {
                      type: "callback",
                      value: { sessionId: opts.sessionId, action: "close_session" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

export function buildReleaseResultCard(opts: {
  projectName: string;
  targetEnv: "dev" | "online";
  status?: "succeeded" | "aborted" | "failed";
  ok: boolean;
  summary: string;
  confirmedByOpenId: string;
}): FeishuCard20 {
  const resolvedStatus = opts.status ?? (opts.ok ? "succeeded" : "failed");
  const template =
    resolvedStatus === "succeeded"
      ? "green"
      : resolvedStatus === "aborted"
        ? "orange"
        : "red";
  const label =
    resolvedStatus === "succeeded"
      ? "🎉 发布完成"
      : resolvedStatus === "aborted"
        ? "⚠️ 发布已中止"
        : "❌ 发布失败";
  return {
    schema: "2.0",
    config: { width_mode: "fill" },
    header: {
      template,
      title: {
        tag: "plain_text",
        content: `${label} · ${opts.projectName} (${opts.targetEnv})`,
      },
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: [
            `- **操作人**：\`${opts.confirmedByOpenId}\``,
            `- **目标环境**：\`${opts.targetEnv}\``,
            ``,
            truncateUtf8Bytes(opts.summary, 16_000).text,
          ].join("\n"),
        },
      ],
    },
  };
}

export function buildClosedSessionCard(opts: {
  sessionId: string;
  projectName: string;
  closedByOpenId: string;
}): FeishuCard20 {
  return {
    schema: "2.0",
    config: { width_mode: "fill" },
    header: {
      template: "grey",
      title: { tag: "plain_text", content: `🗑️ 会话已关闭 · ${opts.projectName}` },
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: `会话 \`${opts.sessionId.slice(0, 8)}\` 已由 \`${opts.closedByOpenId}\` 关闭。如需重新激活，请在话题内发送 \`/reopen\`。`,
        },
      ],
    },
  };
}
