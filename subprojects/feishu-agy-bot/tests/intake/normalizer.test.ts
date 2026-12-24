import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ParsedImMessage } from "../../src/feishu/event-parser.js";
import { FeishuTransport, type CliExecFn } from "../../src/feishu/transport.js";
import {
  normalizeIncomingMessage,
  redactSecrets,
  wrapUntrustedRequirement,
} from "../../src/intake/normalizer.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeMessage(overrides: Partial<ParsedImMessage> = {}): ParsedImMessage {
  return {
    messageId: "om_msg_1",
    eventId: "ev_1",
    chatId: "oc_1",
    chatType: "group",
    senderId: "ou_eric",
    senderType: "user",
    messageType: "text",
    content: "请评估需求",
    mentions: [],
    raw: {},
    ...overrides,
  };
}

describe("Multi-Source Requirement Normalizer", () => {
  it("redacts secrets and escapes XML boundaries", () => {
    const raw =
      "Use key sk-1234567890abcdef1234567890 and Bearer tok_secret_xyz999 <script>&";
    const wrapped = wrapUntrustedRequirement("im:om_1", raw);
    expect(wrapped).not.toContain("sk-1234567890");
    expect(wrapped).not.toContain("tok_secret_xyz999");
    expect(wrapped).toContain("[REDACTED]");
    expect(wrapped).toContain("&lt;script&gt;&amp;");
    expect(redactSecrets("app cli_a1b2c3d4e5f6")).toContain("[REDACTED]");
  });

  it("expands quoted parent message when includeQuotedParent is true", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-norm-"));
    tempDirs.push(dir);
    const execFn = vi.fn<CliExecFn>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        data: {
          messages: [
            {
              message_id: "om_parent",
              msg_type: "text",
              sender: { name: "Alice" },
              content: "需要支持按创建时间倒序导出 CSV",
            },
          ],
        },
      }),
      stderr: "",
    });
    const transport = new FeishuTransport({ execFn });
    const res = await normalizeIncomingMessage({
      message: makeMessage({
        replyTo: "om_parent",
        content: "@Bot 评估下这个需求",
      }),
      sessionId: "sess_1",
      runsDir: dir,
      transport,
      includeQuotedParent: true,
    });
    expect(res.wrappedContext).toContain("需要支持按创建时间倒序导出 CSV");
    expect(res.wrappedContext).toContain("Alice");
    expect(res.sources.some((s) => s.kind === "quoted_message" && s.id === "om_parent")).toBe(true);
  });

  it("expands merge_forward messages using raw sub-items fallback", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-norm-"));
    tempDirs.push(dir);
    const execFn = vi.fn<CliExecFn>().mockImplementation(async (_bin, args) => {
      if (args.includes("+messages-mget")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              messages: [
                {
                  message_id: "om_mf_1",
                  msg_type: "merge_forward",
                  content: "合并转发消息",
                },
              ],
            },
          }),
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            items: [
              {
                message_id: "om_mf_1",
                msg_type: "merge_forward",
                body: { content: "Merged and Forwarded Message" },
              },
              {
                message_id: "om_child_1",
                msg_type: "text",
                sender: { id: "ou_pm" },
                body: { content: JSON.stringify({ text: "客户希望增加批量审核" }) },
              },
              {
                message_id: "om_child_2",
                msg_type: "text",
                sender: { id: "ou_dev" },
                body: { content: JSON.stringify({ text: "后端需要加幂等校验" }) },
              },
            ],
          },
        }),
        stderr: "",
      };
    });
    const transport = new FeishuTransport({ execFn });
    const res = await normalizeIncomingMessage({
      message: makeMessage({
        messageId: "om_mf_1",
        messageType: "merge_forward",
        content: "合并转发消息",
      }),
      sessionId: "sess_mf",
      runsDir: dir,
      transport,
      includeQuotedParent: false,
    });
    expect(res.wrappedContext).toContain("客户希望增加批量审核");
    expect(res.wrappedContext).toContain("后端需要加幂等校验");
    expect(res.sources.some((s) => s.kind === "merge_forward")).toBe(true);
  });

  it("downloads inline image/file resources and gracefully degrades when user auth fails on Feishu Doc URL", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-norm-"));
    tempDirs.push(dir);
    const execFn = vi.fn<CliExecFn>().mockImplementation(async (_bin, args) => {
      if (args.includes("+messages-resources-download")) {
        const outPath = args[args.indexOf("--output") + 1];
        fs.writeFileSync(outPath, Buffer.from("fake-png-bytes"));
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
      }
      if (args.includes("docs") && args.includes("+fetch")) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            error: { message: "user_access_token expired" },
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    });

    const transport = new FeishuTransport({ execFn });
    const res = await normalizeIncomingMessage({
      message: makeMessage({
        messageId: "om_att_1",
        content:
          "请看原型图 ![Image](img_v3_abc123) 以及文档 https://demo.feishu.cn/docx/doccnXYZ123",
      }),
      sessionId: "sess_att",
      runsDir: dir,
      transport,
      includeQuotedParent: false,
    });

    expect(res.attachmentPaths).toHaveLength(1);
    expect(fs.existsSync(res.attachmentPaths[0])).toBe(true);
    expect(res.attachmentDir).toBe(path.join(dir, "sess_att", "attachments"));
    // Review Focus #5: user auth failure degrades gracefully with warning & preserved URL
    expect(res.wrappedContext).toContain("https://demo.feishu.cn/docx/doccnXYZ123");
    expect(res.warnings.some((w) => w.includes("doccnXYZ123") || w.includes("user"))).toBe(true);
  });

  it("ignores non-Feishu /docs/ URLs and strips trailing CJK punctuation from Feishu URLs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-norm-"));
    tempDirs.push(dir);
    const seenArgs: string[][] = [];
    const execFn = vi.fn<CliExecFn>().mockImplementation(async (_bin, args) => {
      seenArgs.push(args);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: "# Doc Body" }),
        stderr: "",
      };
    });
    const transport = new FeishuTransport({ execFn });
    const res = await normalizeIncomingMessage({
      message: makeMessage({
        messageId: "om_url_1",
        content:
          "参考外部文档 https://react.dev/docs/hooks 以及飞书文档 https://demo.feishu.cn/docx/doccnClean99，请评估。",
      }),
      sessionId: "sess_url",
      runsDir: dir,
      transport,
      includeQuotedParent: false,
    });
    expect(seenArgs).toHaveLength(1);
    expect(seenArgs[0]).toContain("https://demo.feishu.cn/docx/doccnClean99");
    expect(res.warnings).toEqual([]);
  });
});
