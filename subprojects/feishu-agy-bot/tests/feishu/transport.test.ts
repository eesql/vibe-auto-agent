import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildClosedSessionCard,
  buildDevReviewCard,
  buildLockedPlanCard,
  buildLockedSpecCard,
  buildPrCreatedCard,
  buildProjectSelectCard,
  buildSpecReviewCard,
  FeishuTransport,
  splitMarkdownChunks,
  type CliExecFn,
} from "../../src/feishu/transport.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Feishu Transport & Card 2.0 Builders", () => {
  it("replies in thread using im +messages-reply --as bot and extracts message_id", async () => {
    const execFn = vi.fn<CliExecFn>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        data: { message_id: "om_reply_1" },
      }),
      stderr: "",
    });
    const transport = new FeishuTransport({ execFn });
    const res = await transport.replyTextInThread("om_root_1", "Evaluating...");
    expect(res.messageId).toBe("om_reply_1");
    expect(execFn).toHaveBeenCalledWith(
      "lark-cli",
      expect.arrayContaining([
        "im",
        "+messages-reply",
        "--message-id",
        "om_root_1",
        "--reply-in-thread",
        "--text",
        "Evaluating...",
        "--as",
        "bot",
        "--json",
      ]),
      expect.anything(),
    );
  });

  it("updates card via POST /open-apis/interactive/v1/card/update with Card 2.0 schema", async () => {
    const execFn = vi.fn<CliExecFn>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, data: {} }),
      stderr: "",
    });
    const transport = new FeishuTransport({ execFn });
    const card = buildLockedSpecCard({
      sessionId: "sess-12345678",
      projectName: "Demo App",
      specPath: "docs/superpowers/specs/2026-12-23-demo.md",
      specSha256: "abcdef1234567890",
      agyConversationId: "conv-999",
      confirmedByOpenId: "ou_eric",
    });
    expect(card.schema).toBe("2.0");
    await transport.updateCardByToken("tok_1", card);

    const args = execFn.mock.calls[0][1];
    expect(args).toContain("/open-apis/interactive/v1/card/update");
    const dataArg = args[args.indexOf("--data") + 1];
    const parsed = JSON.parse(dataArg) as { token: string; card: { schema: string } };
    expect(parsed.token).toBe("tok_1");
    expect(parsed.card.schema).toBe("2.0");
    expect(JSON.stringify(card)).toContain("agy -r conv-999");
    expect(JSON.stringify(card)).toContain("generate_plan");
  });

  it("rejects path traversal and enforces maxBytes limit on downloadResource", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-dl-"));
    tempDirs.push(dir);
    const execFn = vi.fn<CliExecFn>().mockImplementation(async (_bin, args) => {
      const outPath = args[args.indexOf("--output") + 1];
      fs.writeFileSync(outPath, Buffer.alloc(2048, 0x61));
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" };
    });
    const transport = new FeishuTransport({ execFn });

    await expect(
      transport.downloadResource({
        messageId: "om_1",
        fileKey: "img_1",
        type: "image",
        outputPath: path.join(dir, "../escape.png"),
        allowedBaseDir: dir,
      }),
    ).rejects.toThrow(/traversal|outside/i);

    const targetPath = path.join(dir, "big.png");
    await expect(
      transport.downloadResource({
        messageId: "om_1",
        fileKey: "img_1",
        type: "image",
        outputPath: targetPath,
        allowedBaseDir: dir,
        maxBytes: 1024,
      }),
    ).rejects.toThrow(/exceeds max size/i);
    expect(fs.existsSync(targetPath)).toBe(false);
  });

  it("truncates oversized Spec (> 24KB) inside Card 2.0 safely below Feishu 30KB cap", () => {
    const hugeSpec = "# Big Spec\n" + "需求明细内容。\n".repeat(3000);
    expect(Buffer.byteLength(hugeSpec, "utf8")).toBeGreaterThan(24_000);

    const card = buildSpecReviewCard({
      sessionId: "sess-1",
      projectName: "Demo",
      executionTarget: "local",
      summaryMarkdown: "可行性评估完成。",
      specMarkdown: hugeSpec,
      agyConversationId: "conv-1",
    });
    const serialized = JSON.stringify(card);
    expect(card.schema).toBe("2.0");
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(26_000);
    expect(serialized).toContain("已截断");
  });

  it("builds project select and closed session Card 2.0 payloads", () => {
    const selectCard = buildProjectSelectCard({
      sessionId: "sess-1",
      projects: [
        {
          slug: "app-a",
          name: "App A",
          executionTarget: "local",
          repoDir: "/tmp/a",
          specOutputDir: "docs/superpowers/specs",
        },
      ],
      previewText: "请帮我加一个导出按钮",
    });
    expect(selectCard.schema).toBe("2.0");
    expect(JSON.stringify(selectCard)).toContain("select_static");

    const closedCard = buildClosedSessionCard({
      sessionId: "sess-1",
      projectName: "App A",
      closedByOpenId: "ou_eric",
    });
    expect(closedCard.schema).toBe("2.0");
    expect(JSON.stringify(closedCard)).toContain("已关闭");
  });

  it("enforces strict Card JSON 2.0 schema (width_mode, behaviors callback) and serialized <26KB cap with huge warnings and quotes", () => {
    const selectCard = buildProjectSelectCard({
      sessionId: "sess-schema",
      projects: [
        {
          slug: "app-a",
          name: "App A",
          executionTarget: "local",
          repoDir: "/tmp/a",
          specOutputDir: "docs/superpowers/specs",
        },
      ],
      previewText: "需求",
    });
    const selectJson = JSON.stringify(selectCard);
    expect(selectJson).not.toContain("wide_screen_mode");
    expect(selectCard.config?.width_mode).toBe("fill");
    const selectEl = selectCard.body.elements.find((e) => e.tag === "select_static") as Record<string, unknown>;
    expect(selectEl.value).toBeUndefined();
    expect(selectEl.behaviors).toEqual([
      { type: "callback", value: { sessionId: "sess-schema", action: "select_project" } },
    ]);

    const noisySpec = '"\n\\'.repeat(4000);
    const hugeWarnings = Array.from({ length: 20 }, (_, i) => `warning-${i}: ` + "x".repeat(1500));
    const reviewCard = buildSpecReviewCard({
      sessionId: "sess-schema",
      projectName: "App A",
      executionTarget: "local",
      summaryMarkdown: "摘要",
      specMarkdown: noisySpec,
      warnings: hugeWarnings,
    });
    const reviewJson = JSON.stringify(reviewCard);
    expect(reviewJson).not.toContain("wide_screen_mode");
    expect(reviewCard.config?.width_mode).toBe("fill");
    expect(reviewJson).toContain('"behaviors":[{"type":"callback"');
    expect(Buffer.byteLength(reviewJson, "utf8")).toBeLessThan(26_000);

    const lockedPlan = buildLockedPlanCard({
      sessionId: "sess-p2",
      projectName: "App A",
      specPath: "docs/s.md",
      planPath: "docs/p.md",
      planSha256: "1234567890abcdef",
      agyConversationId: "conv-p2",
      confirmedByOpenId: "ou_eric",
    });
    expect(JSON.stringify(lockedPlan)).toContain("start_dev");

    const devReview = buildDevReviewCard({
      sessionId: "sess-p2",
      projectName: "App A",
      branchName: "bot/demo-1234",
      changedFiles: ["src/a.ts"],
      verifySummary: "✅ npm test (0)",
      reviewApproved: true,
      reviewSummary: "LGTM",
      reviewFindings: [],
    });
    expect(devReview.config?.width_mode).toBe("fill");
    expect(JSON.stringify(devReview)).toContain("create_pr");

    const prCard = buildPrCreatedCard({
      sessionId: "sess-p2",
      projectName: "App A",
      branchName: "bot/demo-1234",
      commitSha: "abcdef123456",
      prUrl: "https://github.com/org/repo/pull/9",
      confirmedByOpenId: "ou_eric",
    });
    expect(JSON.stringify(prCard)).toContain("https://github.com/org/repo/pull/9");
    expect(JSON.stringify(prCard)).not.toContain("create_pr");

    const longMd = Array.from({ length: 12 }, (_, i) => `## Section ${i}\n` + "中文内容测试段落".repeat(60)).join("\n\n");
    const chunks = splitMarkdownChunks(longMd, 4000, 4);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.length).toBeLessThanOrEqual(4);
    expect(Buffer.byteLength(chunks[0], "utf8")).toBeLessThanOrEqual(4000);
  });
});
