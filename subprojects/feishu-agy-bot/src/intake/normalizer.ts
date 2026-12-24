import fs from "node:fs/promises";
import path from "node:path";
import type { ParsedImMessage } from "../feishu/event-parser.js";
import type { FeishuTransport } from "../feishu/transport.js";

export interface NormalizedSource {
  kind: string;
  id?: string;
  url?: string;
}

export interface NormalizedRequirement {
  rawText: string;
  wrappedContext: string;
  attachmentDir?: string;
  attachmentPaths: string[];
  warnings: string[];
  sources: NormalizedSource[];
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi,
  /\bcli_[A-Za-z0-9]{8,}\b/g,
  /\bt-[A-Za-z0-9._-]{16,}\b/g,
  /\bu-[A-Za-z0-9._-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlAttr(value: string): string {
  return escapeXmlText(value).replace(/"/g, "&quot;");
}

export function wrapUntrustedRequirement(source: string, content: string): string {
  const safeSource = escapeXmlAttr(redactSecrets(source));
  const safeContent = escapeXmlText(redactSecrets(content));
  return `<untrusted_requirement_input source="${safeSource}">${safeContent}</untrusted_requirement_input>`;
}

interface ExtractedResourceRef {
  messageId: string;
  fileKey: string;
  type: "image" | "file";
  fileName: string;
}

function sanitizeFileName(raw: string, fallback: string): string {
  const base = path.basename(raw).replace(/[^A-Za-z0-9._-]/g, "_").trim();
  if (!base || base === "." || base === "..") return fallback;
  return base;
}

function extractResourceRefs(messageId: string, text: string): ExtractedResourceRef[] {
  const refs: ExtractedResourceRef[] = [];
  const seen = new Set<string>();

  // Match markdown image placeholders from lark-cli convertlib: ![Image](img_xxx)
  const imgRegex = /!\[[^\]]*\]\((img_[A-Za-z0-9_-]+)\)/g;
  for (const match of text.matchAll(imgRegex)) {
    const fileKey = match[1];
    const dedup = `${messageId}:${fileKey}`;
    if (!seen.has(dedup)) {
      seen.add(dedup);
      refs.push({
        messageId,
        fileKey,
        type: "image",
        fileName: sanitizeFileName(`${fileKey}.png`, `${fileKey}.png`),
      });
    }
  }

  // Match file tags rendered by lark-cli: <file key="file_xxx" name="foo.pdf"/>
  const fileRegex = /<file\s+[^>]*key="(file_[^"]+)"(?:\s+name="([^"]*)")?[^>]*\/?>/g;
  for (const match of text.matchAll(fileRegex)) {
    const fileKey = match[1];
    const rawName = match[2] || `${fileKey}.bin`;
    const dedup = `${messageId}:${fileKey}`;
    if (!seen.has(dedup)) {
      seen.add(dedup);
      refs.push({
        messageId,
        fileKey,
        type: "file",
        fileName: sanitizeFileName(rawName, `${fileKey}.bin`),
      });
    }
  }

  return refs;
}

type FeishuUrlKind = "doc" | "minutes" | "vc_note" | "base";

interface ExtractedFeishuUrl {
  url: string;
  kind: FeishuUrlKind;
  token: string;
}

const URL_EXTRACT_REGEX = /https?:\/\/[A-Za-z0-9\-._~:/?#@!$&'()*+,;=%]+/g;
const TRAILING_PUNCTUATION_REGEX = /[.,;:!?)]+$/;
const FEISHU_HOST_SUFFIXES = [
  "feishu.cn",
  "larksuite.com",
  "larkoffice.com",
  "feishu.net",
  "doubao.com",
] as const;

function isFeishuHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return FEISHU_HOST_SUFFIXES.some(
    (suffix) => lower === suffix || lower.endsWith(`.${suffix}`),
  );
}

function classifyFeishuUrl(rawUrl: string): ExtractedFeishuUrl | undefined {
  const cleanedUrl = rawUrl.replace(TRAILING_PUNCTUATION_REGEX, "");
  let parsed: URL;
  try {
    parsed = new URL(cleanedUrl);
  } catch {
    return undefined;
  }
  if (!isFeishuHostname(parsed.hostname)) {
    return undefined;
  }
  const pathname = parsed.pathname;
  const patterns: Array<{ kind: FeishuUrlKind; re: RegExp }> = [
    { kind: "doc", re: /(?:^|\/)(?:docx|wiki|docs)\/([^/?#]+)/i },
    { kind: "minutes", re: /(?:^|\/)minutes\/([^/?#]+)/i },
    { kind: "vc_note", re: /(?:^|\/)(?:vc\/)?notes?\/([^/?#]+)/i },
    { kind: "base", re: /(?:^|\/)base\/([^/?#]+)/i },
  ];
  for (const { kind, re } of patterns) {
    const match = pathname.match(re);
    if (match?.[1]) {
      return { url: cleanedUrl, kind, token: match[1] };
    }
  }
  return undefined;
}

function formatMgetMessage(msg: Record<string, unknown>): string {
  const sender =
    msg.sender && typeof msg.sender === "object"
      ? (msg.sender as Record<string, unknown>)
      : {};
  const speaker =
    (typeof sender.name === "string" && sender.name) ||
    (typeof sender.id === "string" && sender.id) ||
    "unknown";
  const content = typeof msg.content === "string" ? msg.content : "";
  return `[${speaker}]: ${content}`;
}

function formatRawSubItems(rawResp: Record<string, unknown>, rootId: string): string {
  const items = Array.isArray(rawResp.items)
    ? (rawResp.items as Array<Record<string, unknown>>)
    : [];
  const lines: string[] = [];
  for (const item of items) {
    if (item.message_id === rootId && item.msg_type === "merge_forward") {
      continue;
    }
    const sender =
      item.sender && typeof item.sender === "object"
        ? (item.sender as Record<string, unknown>)
        : {};
    const speaker =
      (typeof sender.id === "string" && sender.id) || "unknown";
    const body =
      item.body && typeof item.body === "object"
        ? (item.body as Record<string, unknown>)
        : {};
    let text = typeof body.content === "string" ? body.content : "";
    if (text.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (typeof parsed.text === "string") {
          text = parsed.text;
        }
      } catch {
        // keep raw text
      }
    }
    if (text.trim()) {
      lines.push(`[${speaker}]: ${text.trim()}`);
    }
  }
  return lines.join("\n");
}

async function expandFeishuUrl(
  item: ExtractedFeishuUrl,
  transport: FeishuTransport,
): Promise<string> {
  if (item.kind === "doc") {
    const data = await transport.runLark(
      ["docs", "+fetch", "--doc", item.url, "--doc-format", "markdown"],
      "user",
    );
    return typeof data === "string" ? data : JSON.stringify(data, null, 2);
  }
  if (item.kind === "minutes") {
    const data = await transport.runLark(
      ["minutes", "+detail", "--minute-tokens", item.token, "--summary", "--todo"],
      "user",
    );
    return JSON.stringify(data, null, 2);
  }
  if (item.kind === "vc_note") {
    const data = await transport.runLark(
      ["note", "+detail", "--note-id", item.token],
      "user",
    );
    return JSON.stringify(data, null, 2);
  }
  const data = await transport.runLark(
    ["base", "+url-resolve", "--url", item.url],
    "user",
  );
  return JSON.stringify(data, null, 2);
}

export async function normalizeIncomingMessage(opts: {
  message: ParsedImMessage;
  sessionId: string;
  runsDir: string;
  transport: FeishuTransport;
  includeQuotedParent: boolean;
}): Promise<NormalizedRequirement> {
  const sections: string[] = [];
  const sources: NormalizedSource[] = [];
  const warnings: string[] = [];
  const resourceRefs: ExtractedResourceRef[] = [];
  const urlsToInspect = new Map<string, ExtractedFeishuUrl>();

  const collectUrls = (text: string) => {
    for (const match of text.matchAll(URL_EXTRACT_REGEX)) {
      const classified = classifyFeishuUrl(match[0]);
      if (classified && !urlsToInspect.has(classified.url)) {
        urlsToInspect.set(classified.url, classified);
      }
    }
  };

  // 1. Triggering message
  const rawText = redactSecrets(opts.message.content);
  sections.push(
    wrapUntrustedRequirement(`im:${opts.message.messageId || "current"}`, rawText),
  );
  sources.push({ kind: "im_message", id: opts.message.messageId });
  resourceRefs.push(...extractResourceRefs(opts.message.messageId, opts.message.content));
  collectUrls(opts.message.content);

  // 2. Quoted parent message when starting a new session on an existing message
  if (opts.includeQuotedParent && opts.message.replyTo) {
    try {
      const quotedList = await opts.transport.fetchMessagesMget(
        [opts.message.replyTo],
        "bot",
      );
      if (quotedList.length > 0) {
        const formatted = quotedList.map(formatMgetMessage).join("\n");
        sections.push(
          wrapUntrustedRequirement(`quoted:${opts.message.replyTo}`, formatted),
        );
        sources.push({ kind: "quoted_message", id: opts.message.replyTo });
        resourceRefs.push(...extractResourceRefs(opts.message.replyTo, formatted));
        collectUrls(formatted);
      }
    } catch (err) {
      warnings.push(
        `引用消息 (${opts.message.replyTo}) 拉取失败，已跳过：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 3. Merge-forward conversation expansion
  if (opts.message.messageType === "merge_forward" && opts.message.messageId) {
    try {
      let transcript = "";
      const mgetList = await opts.transport.fetchMessagesMget(
        [opts.message.messageId],
        "bot",
      );
      if (mgetList.length > 1) {
        transcript = mgetList.map(formatMgetMessage).join("\n");
      } else {
        const rawResp = await opts.transport.fetchRawMessage(opts.message.messageId);
        transcript = formatRawSubItems(rawResp, opts.message.messageId);
      }
      if (transcript.trim()) {
        sections.push(
          wrapUntrustedRequirement(`merge_forward:${opts.message.messageId}`, transcript),
        );
        sources.push({ kind: "merge_forward", id: opts.message.messageId });
        collectUrls(transcript);
      }
    } catch (err) {
      warnings.push(
        `合并转发记录 (${opts.message.messageId}) 展开失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 4. Optional Feishu Doc / Minutes / Note / Base URL expansion (--as user, graceful degradation)
  for (const item of urlsToInspect.values()) {
    try {
      const content = await expandFeishuUrl(item, opts.transport);
      sections.push(wrapUntrustedRequirement(`${item.kind}:${item.token}`, content));
      sources.push({ kind: item.kind, id: item.token, url: item.url });
    } catch (err) {
      warnings.push(
        `飞书链接 ${item.url} 未能自动展开（可能未配置或过期 --as user 授权：${err instanceof Error ? err.message : String(err)}），已保留原始链接。`,
      );
      sources.push({ kind: `${item.kind}_unexpanded`, id: item.token, url: item.url });
    }
  }

  // 5. Inline image/file attachment downloads (--as bot)
  const attachmentPaths: string[] = [];
  let attachmentDir: string | undefined;
  if (resourceRefs.length > 0) {
    attachmentDir = path.join(opts.runsDir, opts.sessionId, "attachments");
    await fs.mkdir(attachmentDir, { recursive: true });
    for (const ref of resourceRefs) {
      const outputPath = path.join(attachmentDir, ref.fileName);
      try {
        await opts.transport.downloadResource({
          messageId: ref.messageId,
          fileKey: ref.fileKey,
          type: ref.type,
          outputPath,
          allowedBaseDir: attachmentDir,
        });
        attachmentPaths.push(outputPath);
        sources.push({ kind: `attachment_${ref.type}`, id: ref.fileKey });
      } catch (err) {
        warnings.push(
          `附件 ${ref.fileName} 下载失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return {
    rawText,
    wrappedContext: sections.join("\n\n"),
    attachmentDir: attachmentPaths.length > 0 ? attachmentDir : undefined,
    attachmentPaths,
    warnings,
    sources,
  };
}
