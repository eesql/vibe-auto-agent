import fs from "node:fs/promises";
import path from "node:path";
import { runLarkCli } from "../lark/cli-runner.js";
import { redactSecrets } from "../security/secret-redactor.js";
import type { CollectedBundle } from "../triage/triage-engine.js";

export type { CollectedBundle };

export type FeishuSourceKind =
  | "spark_page"
  | "doc"
  | "minutes"
  | "vc_note"
  | "base"
  | "unknown";

export type CollectCliRunner = (
  args: string[],
  opts: { identity: "user" | "bot" },
) => Promise<unknown>;

export interface ImResourceRequest {
  messageId: string;
  fileKey: string;
  type: "image" | "file";
  fileName?: string;
}

export interface CollectRequest {
  taskId: string;
  runsDir: string;
  rawMessage: string;
  urls?: string[];
  imMessageIds?: string[];
  driveFileTokens?: string[];
  vcNoteIds?: string[];
  imResources?: ImResourceRequest[];
  maxResourceBytes?: number;
}

const DEFAULT_MAX_RESOURCE_BYTES = 10 * 1024 * 1024;

function sanitizeResourceFileName(raw: string): string {
  if (
    !raw ||
    raw.includes("\0") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.includes("..") ||
    path.isAbsolute(raw)
  ) {
    throw new Error(`Invalid resource filename: "${raw}"`);
  }
  const base = path.basename(raw).trim();
  if (!base || base === "." || base === "..") {
    throw new Error(`Invalid resource filename: "${raw}"`);
  }
  return base;
}

export interface CollectInputsOptions {
  runCli?: CollectCliRunner;
}

interface CollectedEntry {
  kind: string;
  id?: string;
  url?: string;
  sourceLabel: string;
  payload: unknown;
}

const URL_PATTERNS: Array<{ kind: FeishuSourceKind; pattern: RegExp }> = [
  { kind: "spark_page", pattern: /(?:^|\/)page\/([^/?#]+)/i },
  { kind: "minutes", pattern: /(?:^|\/)minutes\/([^/?#]+)/i },
  { kind: "vc_note", pattern: /(?:^|\/)(?:vc\/)?notes?\/([^/?#]+)/i },
  { kind: "doc", pattern: /(?:^|\/)(?:docx|wiki|docs)\/([^/?#]+)/i },
  { kind: "base", pattern: /(?:^|\/)base\/([^/?#]+)/i },
];

function extractPathname(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return rawUrl.split(/[?#]/, 1)[0] ?? rawUrl;
  }
}

function extractToken(rawUrl: string): string | undefined {
  const pathname = extractPathname(rawUrl);
  for (const { pattern } of URL_PATTERNS) {
    const match = pathname.match(pattern);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

/**
 * Classifies a Feishu/Lark URL into its corresponding intake source kind.
 * Strictly routes /page/<meta_token> to spark_page and separates vc_note from minutes.
 */
export function classifyFeishuUrl(url: string): FeishuSourceKind {
  const pathname = extractPathname(url);
  for (const { kind, pattern } of URL_PATTERNS) {
    if (pattern.test(pathname)) {
      return kind;
    }
  }
  return "unknown";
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

/**
 * Redacts secrets and wraps external text inside an escaped untrusted boundary tag.
 */
export function wrapUntrustedInput(source: string, content: string): string {
  const safeSource = escapeXmlAttr(redactSecrets(source));
  const safeBody = escapeXmlText(redactSecrets(content));
  return `<untrusted_business_input source="${safeSource}">${safeBody}</untrusted_business_input>`;
}

function serializePayload(payload: unknown): string {
  if (typeof payload === "string") {
    return payload;
  }
  return JSON.stringify(payload, null, 2) ?? "";
}

function redactUnknown(value: unknown): unknown {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map(redactUnknown);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactUnknown(v);
    }
    return out;
  }
  return value;
}

async function fetchUrlSource(
  url: string,
  runCli: CollectCliRunner,
): Promise<CollectedEntry> {
  const kind = classifyFeishuUrl(url);
  const id = extractToken(url);
  const sourceLabel = id ? `${kind}:${id}` : `${kind}:${url}`;

  if (kind === "spark_page") {
    const payload = await runCli(
      ["apps", "+get", "--app-id", id ?? url],
      { identity: "user" },
    );
    return { kind, id, url, sourceLabel, payload };
  }

  if (kind === "minutes") {
    const payload = await runCli(
      [
        "minutes",
        "+detail",
        "--minute-tokens",
        id ?? url,
        "--summary",
        "--todo",
        "--chapter",
        "--transcript",
      ],
      { identity: "user" },
    );
    return { kind, id, url, sourceLabel, payload };
  }

  if (kind === "vc_note") {
    const noteId = id ?? url;
    const detail = await runCli(
      ["note", "+detail", "--note-id", noteId],
      { identity: "user" },
    );
    const transcript = await runCli(
      ["note", "+transcript", "--note-id", noteId],
      { identity: "user" },
    );
    return { kind, id, url, sourceLabel, payload: { detail, transcript } };
  }

  if (kind === "doc") {
    const payload = await runCli(
      ["docs", "+fetch", "--doc", url, "--doc-format", "markdown"],
      { identity: "user" },
    );
    return { kind, id, url, sourceLabel, payload };
  }

  if (kind === "base") {
    const payload = await runCli(
      ["base", "+url-resolve", "--url", url],
      { identity: "user" },
    );
    return { kind, id, url, sourceLabel, payload };
  }

  const payload = await runCli(
    ["drive", "+inspect", "--url", url],
    { identity: "user" },
  );
  return { kind: "drive", id, url, sourceLabel: `drive:${url}`, payload };
}

/**
 * Collects multi-source requirements (IM, Drive, Docs, Minutes, VC Note, Base, Spark Page),
 * redacts secrets, wraps all external text in <untrusted_business_input> boundaries,
 * and persists normalized artifacts under <runsDir>/<taskId>/inputs/.
 */
export async function collectInputs(
  req: CollectRequest,
  opts: CollectInputsOptions = {},
): Promise<CollectedBundle> {
  const runCli: CollectCliRunner =
    opts.runCli ?? ((args, cliOpts) => runLarkCli(args, cliOpts));

  const entries: CollectedEntry[] = [];

  for (const url of req.urls ?? []) {
    entries.push(await fetchUrlSource(url, runCli));
  }

  for (const noteId of req.vcNoteIds ?? []) {
    const detail = await runCli(
      ["note", "+detail", "--note-id", noteId],
      { identity: "user" },
    );
    const transcript = await runCli(
      ["note", "+transcript", "--note-id", noteId],
      { identity: "user" },
    );
    entries.push({
      kind: "vc_note",
      id: noteId,
      sourceLabel: `vc_note:${noteId}`,
      payload: { detail, transcript },
    });
  }

  for (const messageId of req.imMessageIds ?? []) {
    const payload = await runCli(
      ["im", "+messages-get", "--message-id", messageId],
      { identity: "bot" },
    );
    entries.push({
      kind: "im",
      id: messageId,
      sourceLabel: `im:${messageId}`,
      payload,
    });
  }

  for (const fileToken of req.driveFileTokens ?? []) {
    const payload = await runCli(
      ["drive", "+inspect", "--file-token", fileToken],
      { identity: "user" },
    );
    entries.push({
      kind: "drive",
      id: fileToken,
      sourceLabel: `drive:${fileToken}`,
      payload,
    });
  }

  const redactedRawMessage = redactSecrets(req.rawMessage);
  const wrappedSections = [
    wrapUntrustedInput("im:raw_message", redactedRawMessage),
    ...entries.map((entry) =>
      wrapUntrustedInput(entry.sourceLabel, serializePayload(entry.payload)),
    ),
  ];
  const wrappedPromptContext = wrappedSections.join("\n\n");

  const sources = entries.map(({ kind, id, url }) => ({
    kind,
    ...(id !== undefined ? { id } : {}),
    ...(url !== undefined ? { url } : {}),
  }));

  const inputsDir = path.join(req.runsDir, req.taskId, "inputs");
  await fs.mkdir(inputsDir, { recursive: true });

  const artifactPaths: string[] = [];
  const maxResourceBytes = req.maxResourceBytes ?? DEFAULT_MAX_RESOURCE_BYTES;
  if (req.imResources && req.imResources.length > 0) {
    const attachmentsDir = path.resolve(inputsDir, "attachments");
    await fs.mkdir(attachmentsDir, { recursive: true });
    for (const res of req.imResources) {
      const fallbackExt = res.type === "image" ? "png" : "bin";
      const safeName = sanitizeResourceFileName(
        res.fileName ?? `${res.fileKey}.${fallbackExt}`,
      );
      const outputPath = path.resolve(attachmentsDir, safeName);
      if (!outputPath.startsWith(attachmentsDir + path.sep)) {
        throw new Error(`Invalid resource filename: "${safeName}"`);
      }

      const payload = await runCli(
        [
          "im",
          "+messages-resources-download",
          "--message-id",
          res.messageId,
          "--file-key",
          res.fileKey,
          "--type",
          res.type,
          "--output",
          outputPath,
        ],
        { identity: "bot" },
      );

      const fileStat = await fs.stat(outputPath);
      if (fileStat.size > maxResourceBytes) {
        await fs.rm(outputPath, { force: true });
        throw new Error(
          `Downloaded resource "${safeName}" exceeds max size (${fileStat.size} > ${maxResourceBytes} bytes)`,
        );
      }

      artifactPaths.push(outputPath);
      entries.push({
        kind: `im_${res.type}`,
        id: res.fileKey,
        sourceLabel: `im_resource:${res.messageId}:${res.fileKey}`,
        payload: {
          messageId: res.messageId,
          fileKey: res.fileKey,
          type: res.type,
          savedPath: outputPath,
          sizeBytes: fileStat.size,
          cli: payload,
        },
      });
    }
  }

  const bundlePath = path.join(inputsDir, "bundle.json");
  const persistedBundle = {
    taskId: req.taskId,
    rawMessage: redactedRawMessage,
    wrappedPromptContext,
    sources,
    entries: entries.map((e) => ({
      kind: e.kind,
      id: e.id,
      url: e.url,
      sourceLabel: e.sourceLabel,
      payload: redactUnknown(e.payload),
    })),
  };

  await fs.writeFile(
    bundlePath,
    JSON.stringify(persistedBundle, null, 2),
    "utf8",
  );
  artifactPaths.push(bundlePath);

  return {
    taskId: req.taskId,
    rawMessage: redactedRawMessage,
    wrappedPromptContext,
    artifactPaths,
    sources,
  };
}
