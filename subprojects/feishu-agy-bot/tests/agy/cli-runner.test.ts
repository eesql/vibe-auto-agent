import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { ProjectConfig } from "../../src/config.js";
import {
  AgyCliRunner,
  buildAgyArgs,
  buildSanitizedAgyEnv,
  type AgySpawnProcess,
} from "../../src/agy/cli-runner.js";
import {
  buildAutoFixPrompt,
  buildDevImplementPrompt,
  buildFollowUpPrompt,
  buildIndependentReviewPrompt,
  buildInitialPlanPrompt,
  buildInitialSpecPrompt,
  buildPlanFollowUpPrompt,
  parseAgyPlanReply,
  parseAgySpecReply,
  parseReviewReply,
} from "../../src/agy/prompt-builder.js";

function createFakeAgyProc(ndjsonLines: string[], exitCode = 0) {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc: AgySpawnProcess = {
    stdout,
    stderr,
    on: (event, listener) => {
      emitter.on(event, listener);
      return proc;
    },
    kill: () => true,
  };
  setImmediate(() => {
    for (const line of ndjsonLines) {
      stdout.write(line + "\n");
    }
    stdout.end();
    stderr.end();
    emitter.emit("close", exitCode);
  });
  return proc;
}

const localProject: ProjectConfig = {
  slug: "demo-local",
  name: "Demo Local",
  executionTarget: "local",
  repoDir: "/tmp/demo-repo",
  specOutputDir: "docs/superpowers/specs",
};

const remoteProject: ProjectConfig = {
  slug: "demo-remote",
  name: "Demo Remote",
  executionTarget: "remote",
  specOutputDir: "docs/superpowers/specs",
  remoteProjectId: "remote-proj-1",
};

describe("Agy CLI Runner & Prompt Builder", () => {
  it("builds real agy CLI args for local and remote targets", () => {
    const localArgs = buildAgyArgs({
      project: localProject,
      prompt: "Evaluate req",
      conversationId: "conv-1",
      attachmentDir: "/tmp/runs/s1/attachments",
      workingDir: "/tmp/demo-repo",
      timeoutSec: 120,
      model: "pro",
    });
    expect(localArgs).toEqual([
      "-p",
      "Evaluate req",
      "--mode",
      "auto",
      "--sandbox",
      "--output-format",
      "stream-json",
      "--settings",
      JSON.stringify({
        permissions: {
          allow: ["command(*)"],
          deny: ["write_file", "edit_file"],
        },
      }),
      "--conversation",
      "conv-1",
      "--add-dir",
      "/tmp/runs/s1/attachments",
      "--model",
      "pro",
    ]);

    const remoteArgs = buildAgyArgs({
      project: remoteProject,
      prompt: "Evaluate cloud req",
      attachmentDir: "/tmp/runs/s2/attachments",
      workingDir: "/tmp/runs/s2",
      timeoutSec: 120,
    });
    expect(remoteArgs).toContain("--remote-agent");
    expect(remoteArgs).toContain("--project");
    expect(remoteArgs).toContain("remote-proj-1");
    expect(remoteArgs).not.toContain("--add-dir");

    const autoArgs = buildAgyArgs({
      project: localProject,
      prompt: "Implement plan",
      conversationId: "conv-1",
      executionMode: "auto",
      workingDir: "/tmp/wt",
      timeoutSec: 300,
    });
    expect(autoArgs[autoArgs.indexOf("--mode") + 1]).toBe("auto");
    expect(autoArgs).toContain("--sandbox");
    expect(autoArgs).toContain("--dangerously-skip-permissions");
    expect(autoArgs).not.toContain("--settings");
  });

  it("treats empty agy SUCCESS response with denied_actions as failure", async () => {
    const runner = new AgyCliRunner({
      spawnFn: vi.fn(() =>
        createFakeAgyProc([
          JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv-denied",
              status: "SUCCESS",
              response: "",
              denied_actions: [{ action: "command", display_name: "Bash" }],
            },
          }),
        ]),
      ),
      gitStatusFn: vi.fn().mockResolvedValue([]),
    });
    const res = await runner.runTurn({
      project: localProject,
      prompt: "Evaluate",
      workingDir: "/tmp/demo-repo",
      timeoutSec: 60,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Bash");
  });

  it("preserves Linux D-Bus/XDG/SSH headless auth env vars while stripping unrelated secrets", () => {
    const env = buildSanitizedAgyEnv({
      PATH: "/usr/bin",
      HOME: "/home/ubuntu",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22",
      FEISHU_APP_SECRET: "secret-should-be-stripped",
    });
    expect(env.XDG_RUNTIME_DIR).toBe("/run/user/1000");
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
    expect(env.SSH_CONNECTION).toBe("127.0.0.1 1 127.0.0.1 22");
    expect(env.FEISHU_APP_SECRET).toBeUndefined();
  });

  it("streams init/step_update/result NDJSON and checks pre/post git status delta (Review Focus #2)", async () => {
    const onConversationId = vi.fn();
    const onProgress = vi.fn();
    const spawnFn = vi.fn(() =>
      createFakeAgyProc([
        JSON.stringify({ event: "init", conversation_id: "conv-abc", model: "gemini" }),
        JSON.stringify({
          event: "step_update",
          step_type: "tool_call",
          tool_call: { name: "read_file" },
        }),
        JSON.stringify({
          event: "result",
          conversation_id: "conv-abc",
          status: "SUCCESS",
          response: "评估完成\n<spec_markdown>\n# Spec\n</spec_markdown>",
          usage: { total_tokens: 420 },
        }),
      ]),
    );

    // Pre-existing dirty file should NOT trigger false alarm
    const cleanDeltaGit = vi
      .fn()
      .mockResolvedValueOnce([" M README.md"])
      .mockResolvedValueOnce([" M README.md"]);

    const runner = new AgyCliRunner({
      spawnFn,
      gitStatusFn: cleanDeltaGit,
    });
    const res = await runner.runTurn({
      project: localProject,
      prompt: "Evaluate",
      workingDir: "/tmp/demo-repo",
      timeoutSec: 60,
      onConversationId,
      onProgress,
    });

    expect(res.ok).toBe(true);
    expect(res.conversationId).toBe("conv-abc");
    expect(onConversationId).toHaveBeenCalledWith("conv-abc");
    expect(onProgress).toHaveBeenCalledWith("read_file");
    expect(res.unexpectedDirtyFiles).toEqual([]);

    // Newly introduced dirty file MUST be flagged
    const dirtyDeltaGit = vi
      .fn()
      .mockResolvedValueOnce([" M README.md"])
      .mockResolvedValueOnce([" M README.md", "?? unexpected.ts"]);
    const runner2 = new AgyCliRunner({
      spawnFn: vi.fn(() =>
        createFakeAgyProc([
          JSON.stringify({
            event: "result",
            conversation_id: "conv-abc",
            status: "SUCCESS",
            response: "done",
          }),
        ]),
      ),
      gitStatusFn: dirtyDeltaGit,
    });
    const res2 = await runner2.runTurn({
      project: localProject,
      prompt: "Evaluate",
      workingDir: "/tmp/demo-repo",
      timeoutSec: 60,
    });
    expect(res2.unexpectedDirtyFiles).toEqual(["?? unexpected.ts"]);
  });

  it("parses real agy CLI nested step_update and result NDJSON envelopes", async () => {
    const onConversationId = vi.fn();
    const onProgress = vi.fn();
    const runner = new AgyCliRunner({
      spawnFn: vi.fn(() =>
        createFakeAgyProc([
          JSON.stringify({
            event: "init",
            conversation_id: "bf155d02-real",
            init: { cwd: "/tmp/demo-repo" },
          }),
          JSON.stringify({
            event: "step_update",
            step_update: {
              conversation_id: "bf155d02-real",
              step_type: "tool_call",
              tool_call: { name: "view_file" },
            },
          }),
          JSON.stringify({
            event: "step_update",
            step_update: {
              conversation_id: "bf155d02-real",
              step_type: "agent_response",
              text_delta: "OK",
            },
          }),
          JSON.stringify({
            event: "result",
            result: {
              conversation_id: "bf155d02-real",
              status: "SUCCESS",
              response: "可行性高\n<spec_markdown>\n# Real Spec\n</spec_markdown>\n",
              usage: { total_tokens: 25489 },
            },
          }),
        ]),
      ),
      gitStatusFn: vi.fn().mockResolvedValue([]),
    });

    const res = await runner.runTurn({
      project: localProject,
      prompt: "Evaluate",
      workingDir: "/tmp/demo-repo",
      timeoutSec: 60,
      onConversationId,
      onProgress,
    });

    expect(res.ok).toBe(true);
    expect(res.conversationId).toBe("bf155d02-real");
    expect(onProgress).toHaveBeenCalledWith("view_file");
    expect(res.response).toContain("# Real Spec");
    expect(res.usage).toEqual({ total_tokens: 25489 });
  });

  it("extracts <spec_markdown> and slug, and preserves undefined on Q&A-only turns (Review Focus #3)", () => {
    const parsed = parseAgySpecReply(
      [
        "可行性：高，预计改动 2 个文件。",
        "待澄清问题：无阻塞问题，可直接确认。",
        "<spec_markdown>",
        "<!-- slug: export-csv -->",
        "# 导出 CSV 功能 Spec",
        "## 1. 背景与目标",
        "支持按创建时间倒序导出。",
        "</spec_markdown>",
      ].join("\n"),
    );
    expect(parsed.displayMarkdown).toContain("可行性：高");
    expect(parsed.displayMarkdown).not.toContain("<spec_markdown>");
    expect(parsed.topicSlug).toBe("export-csv");
    expect(parsed.specMarkdown).toContain("# 导出 CSV 功能 Spec");

    const parsedChineseSlug = parseAgySpecReply(
      "<spec_markdown>\n<!-- slug: 发酵时序行编辑优化 -->\n# 发酵时序行编辑 Spec\n</spec_markdown>",
    );
    expect(parsedChineseSlug.topicSlug).toBe("发酵时序行编辑优化");

    const parsedHeadingFallback = parseAgySpecReply(
      "<spec_markdown>\n# 发酵数据结构与时序优化\n## 1. 背景与目标\n内容\n</spec_markdown>",
    );
    expect(parsedHeadingFallback.topicSlug).toBe("发酵数据结构与时序优化");

    const qaOnly = parseAgySpecReply("这里是指仅导出当前筛选页还是全部数据？");
    expect(qaOnly.specMarkdown).toBeUndefined();
    expect(qaOnly.displayMarkdown).toContain("仅导出当前筛选页");

    const initPrompt = buildInitialSpecPrompt({
      project: localProject,
      requirement: {
        rawText: "新增导出",
        wrappedContext: "<untrusted_requirement_input>新增导出</untrusted_requirement_input>",
        attachmentPaths: [],
        warnings: [],
        sources: [],
      },
    });
    expect(initPrompt).toContain("<spec_markdown>");
    expect(
      buildFollowUpPrompt({
        requirement: {
          rawText: "导出全部数据",
          wrappedContext: "<untrusted_requirement_input>导出全部数据</untrusted_requirement_input>",
          attachmentPaths: [],
          warnings: [],
          sources: [],
        },
      }),
    ).toContain("导出全部数据");

    const planPrompt = buildInitialPlanPrompt({
      project: localProject,
      specPath: "docs/superpowers/specs/2026-12-24-export.md",
      specMarkdown: "# Export Spec",
    });
    expect(planPrompt).toContain("<plan_markdown>");
    expect(planPrompt).toContain("docs/superpowers/specs/2026-12-24-export.md");

    const parsedPlan = parseAgyPlanReply(
      "开发计划已拆分 3 个任务。\n<plan_markdown>\n# Export Plan\n### Task 1\n</plan_markdown>",
    );
    expect(parsedPlan.displayMarkdown).toContain("开发计划已拆分");
    expect(parsedPlan.planMarkdown).toContain("### Task 1");
    expect(
      buildPlanFollowUpPrompt({
        requirement: {
          rawText: "把 Task 2 拆细一点",
          wrappedContext: "<untrusted_requirement_input>把 Task 2 拆细一点</untrusted_requirement_input>",
          attachmentPaths: [],
          warnings: [],
          sources: [],
        },
      }),
    ).toContain("把 Task 2 拆细一点");

    const devPrompt = buildDevImplementPrompt({
      project: localProject,
      specPath: "docs/superpowers/specs/s.md",
      planPath: "docs/superpowers/plans/p.md",
      specMarkdown: "# Spec",
      planMarkdown: "# Plan",
    });
    expect(devPrompt).toContain("git push");
    expect(
      buildAutoFixPrompt({ failuresSummary: "vitest failed", attempt: 1, maxAttempts: 2 }),
    ).toContain("vitest failed");

    const reviewPrompt = buildIndependentReviewPrompt({
      project: localProject,
      specMarkdown: "# Spec",
      changedFiles: ["src/a.ts"],
      diffStat: "src/a.ts | 10 +++",
    });
    expect(reviewPrompt).toContain("<review_json>");

    const parsedRev = parseReviewReply(
      '审查完成\n<review_json>{"approved":true,"summary":"LGTM","findings":[]}</review_json>',
    );
    expect(parsedRev.approved).toBe(true);
    expect(parsedRev.summary).toBe("LGTM");
  });

  it("extracts tool_name from real agy step_update and triggers idle timeout on stall", async () => {
    const onProgress = vi.fn();
    const runner = new AgyCliRunner({
      spawnFn: vi.fn(() =>
        createFakeAgyProc([
          JSON.stringify({
            event: "step_update",
            step_update: {
              conversation_id: "conv-tool",
              step_type: "tool",
              tool_name: "read_file",
            },
          }),
          JSON.stringify({
            event: "result",
            result: {
              conversation_id: "conv-tool",
              status: "SUCCESS",
              response: "ok",
            },
          }),
        ]),
      ),
      gitStatusFn: vi.fn().mockResolvedValue([]),
    });
    const okRes = await runner.runTurn({
      project: localProject,
      prompt: "Check",
      workingDir: "/tmp/demo-repo",
      timeoutSec: 60,
      idleTimeoutSec: 30,
      onProgress,
    });
    expect(okRes.ok).toBe(true);
    expect(onProgress).toHaveBeenCalledWith("read_file");

    // Stalled process triggers idle timeout before wall timeout
    const stallRunner = new AgyCliRunner({
      spawnFn: vi.fn(() => {
        const emitter = new EventEmitter();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const proc: AgySpawnProcess = {
          stdout,
          stderr,
          on: (event, listener) => {
            emitter.on(event, listener);
            return proc;
          },
          kill: () => {
            emitter.emit("close", null);
            return true;
          },
        };
        return proc;
      }),
      gitStatusFn: vi.fn().mockResolvedValue([]),
    });
    const stallRes = await stallRunner.runTurn({
      project: localProject,
      prompt: "Stall",
      workingDir: "/tmp/demo-repo",
      timeoutSec: 60,
      idleTimeoutSec: 0.05,
    });
    expect(stallRes.ok).toBe(false);
    expect(stallRes.error).toContain("stalled with no activity");
  });
});
