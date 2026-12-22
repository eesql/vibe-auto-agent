import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  selectHarnessForPhase,
  resolveCodingHarnessId,
  assertStructuredReviewReport,
} from "../../src/harness/router.js";
import { AntigravityAdapter } from "../../src/harness/antigravity-adapter.js";
import { CodexAdapter } from "../../src/harness/codex-adapter.js";
import type { HarnessAdapter, SpawnFn } from "../../src/harness/types.js";
import { loadConfig } from "../../src/config/schema.js";

const tempDirs: string[] = [];

function createIsolatedGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-harness-test-"));
  tempDirs.push(dir);

  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Test User"], {
    cwd: dir,
    stdio: "ignore",
  });

  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Agent Rules\n", "utf8");
  const skillDir = path.join(dir, ".agents", "skills", "miaoda-offline-tdd");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# TDD Skill\n", "utf8");

  fs.writeFileSync(path.join(dir, "README.md"), "# Demo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });

  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("HarnessAdapter Router (Q3 Option A)", () => {
  it("pairs antigravity coding with codex read-only freshContext review", () => {
    const agy = new AntigravityAdapter({ spawnFn: vi.fn() });
    const cdx = new CodexAdapter({ spawnFn: vi.fn() });
    const reg = new Map<string, HarnessAdapter>([
      ["antigravity", agy],
      ["codex", cdx],
    ]);

    const impl = selectHarnessForPhase("implement", "antigravity", reg);
    expect(impl.adapter.id).toBe("antigravity");
    expect(impl.enforcedProfile).toBe("local_dev_no_prod_cli");

    const rev = selectHarnessForPhase("review", "antigravity", reg);
    expect(rev.adapter.id).toBe("codex");
    expect(rev.enforcedProfile).toBe("read_only");
    expect(rev.freshContext).toBe(true);
  });

  it("pairs codex coding with antigravity read-only freshContext review and forbids same-harness fallback", () => {
    const agy = new AntigravityAdapter({ spawnFn: vi.fn() });
    const cdx = new CodexAdapter({ spawnFn: vi.fn() });
    const fullReg = new Map<string, HarnessAdapter>([
      ["antigravity", agy],
      ["codex", cdx],
    ]);

    const rev = selectHarnessForPhase("review", "codex", fullReg);
    expect(rev.adapter.id).toBe("antigravity");
    expect(rev.enforcedProfile).toBe("read_only");
    expect(rev.freshContext).toBe(true);

    const partialReg = new Map<string, HarnessAdapter>([["antigravity", agy]]);
    expect(() => selectHarnessForPhase("review", "antigravity", partialReg)).toThrow(
      /same-harness fallback/i,
    );
  });

  it("resolves coding harness from AppConfig", () => {
    const cfg = loadConfig({
      ERIC_OPEN_ID: "ou_test_eric",
      DEFAULT_CODING_HARNESS: "codex",
    });
    expect(resolveCodingHarnessId(cfg)).toBe("codex");
  });

  it("includes spec path in review prompt", async () => {
    const spawnFn = vi
      .fn<SpawnFn>()
      .mockResolvedValue({ exitCode: 0, stdout: '{"ok":true}', stderr: "" });
    const cdx = new CodexAdapter({ spawnFn });
    const res = await cdx.runPhase({
      phase: "review",
      workspaceDir: "/tmp/app",
      specPath: "docs/superpowers/specs/2026-12-12-demo-design.md",
      allowedToolsProfile: "read_only",
      maxWallClockSec: 300,
      freshContext: true,
    });
    expect(res.ok).toBe(true);
    const promptArg = String(spawnFn.mock.calls[0][1].join(" "));
    expect(promptArg).toContain("docs/superpowers/specs/2026-12-12-demo-design.md");
  });

  it("exposes accurate capabilities on AntigravityAdapter and CodexAdapter", () => {
    const agy = new AntigravityAdapter({ spawnFn: vi.fn() });
    const cdx = new CodexAdapter({ spawnFn: vi.fn() });

    expect(agy.id).toBe("antigravity");
    expect(agy.capabilities).toEqual({
      supportsSubagents: true,
      supportsNativeSkills: true,
      supportsHeadlessCli: true,
    });

    expect(cdx.id).toBe("codex");
    expect(cdx.capabilities).toEqual({
      supportsSubagents: false,
      supportsNativeSkills: true,
      supportsHeadlessCli: true,
    });
  });

  it("prepares isolated task branch and discovers AGENTS.md and .agents/skills", async () => {
    const repoDir = createIsolatedGitRepo();
    const agy = new AntigravityAdapter({ spawnFn: vi.fn() });

    const handle = await agy.prepareWorkspace({
      taskId: "TK-101",
      repoDir,
    });

    expect(handle.taskId).toBe("TK-101");
    expect(handle.workspaceDir).toBe(repoDir);
    expect(handle.branch).toBe("vibe/TK-101");
    expect(handle.agentsMdPath).toBe(path.join(repoDir, "AGENTS.md"));
    expect(handle.skillsDir).toBe(path.join(repoDir, ".agents", "skills"));
    expect(handle.discoveredSkills).toContain("miaoda-offline-tdd");

    const currentBranch = execFileSync("git", ["branch", "--show-current"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    expect(currentBranch).toBe("vibe/TK-101");
  });

  it("strips prod credentials from spawned env and redacts secrets from outputs", async () => {
    const spawnFn = vi.fn<SpawnFn>().mockResolvedValue({
      exitCode: 0,
      stdout:
        '{"ok":true,"token":"u-secretToken123456"} FEISHU_APP_SECRET=super_secret_val',
      stderr: "Authorization: Bearer my-bearer-secret api_key=sk-12345678",
    });

    const agy = new AntigravityAdapter({
      spawnFn,
      baseEnv: {
        PATH: "/usr/bin",
        HOME: "/tmp/home",
        FEISHU_APP_SECRET: "should-be-stripped",
        OPENAI_API_KEY: "sk-should-be-stripped",
        api_key: "should-be-stripped",
      },
    });

    const res = await agy.runPhase({
      phase: "implement",
      workspaceDir: "/tmp/app",
      specPath: "docs/superpowers/specs/demo.md",
      allowedToolsProfile: "local_dev_no_prod_cli",
      maxWallClockSec: 120,
      freshContext: false,
    });

    const passedEnv = spawnFn.mock.calls[0][2].env;
    expect(passedEnv.FEISHU_APP_SECRET).toBeUndefined();
    expect(passedEnv.OPENAI_API_KEY).toBeUndefined();
    expect(passedEnv.api_key).toBeUndefined();
    expect(passedEnv.LARKSUITE_CLI_NO_UPDATE_NOTIFIER).toBe("1");
    expect(passedEnv.LARKSUITE_CLI_NO_SKILLS_NOTIFIER).toBe("1");

    expect(res.stdout).not.toContain("u-secretToken123456");
    expect(res.stdout).not.toContain("super_secret_val");
    expect(res.stderr).not.toContain("my-bearer-secret");
    expect(res.stderr).not.toContain("sk-12345678");
    expect(res.stdout).toContain("[REDACTED]");
  });

  it("aborts an in-flight session via abort(sessionId)", async () => {
    const spawnFn: SpawnFn = (_cmd, _args, opts) =>
      new Promise((resolve) => {
        opts.signal?.addEventListener("abort", () => {
          resolve({
            exitCode: 143,
            stdout: "",
            stderr: "terminated by SIGTERM",
            aborted: true,
          });
        });
      });

    const cdx = new CodexAdapter({ spawnFn });
    const runPromise = cdx.runPhase({
      phase: "implement",
      workspaceDir: "/tmp/app",
      specPath: "docs/superpowers/specs/demo.md",
      allowedToolsProfile: "local_dev_no_prod_cli",
      maxWallClockSec: 60,
      freshContext: false,
      sessionId: "sess-abort-1",
    });

    await cdx.abort("sess-abort-1");
    const res = await runPromise;

    expect(res.ok).toBe(false);
    expect(res.aborted).toBe(true);
    expect(res.sessionId).toBe("sess-abort-1");
  });

  it("denies writes in review and parses/requires structured review report", async () => {
    const repoDir = createIsolatedGitRepo();
    const spawnFn = vi.fn<SpawnFn>();
    const cdx = new CodexAdapter({ spawnFn });

    // Reject non-read_only profile on review
    const badProfileRes = await cdx.runPhase({
      phase: "review",
      workspaceDir: repoDir,
      specPath: "docs/superpowers/specs/demo.md",
      allowedToolsProfile: "local_dev_no_prod_cli",
      maxWallClockSec: 60,
      freshContext: true,
    });
    expect(badProfileRes.ok).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();

    // Reject dirty working tree after review
    spawnFn.mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(repoDir, "dirty.txt"), "oops\n", "utf8");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          approved: true,
          findings: [],
          summary: "Clean",
        }),
        stderr: "",
      };
    });
    const dirtyRes = await cdx.runPhase({
      phase: "review",
      workspaceDir: repoDir,
      specPath: "docs/superpowers/specs/demo.md",
      allowedToolsProfile: "read_only",
      maxWallClockSec: 60,
      freshContext: true,
    });
    expect(dirtyRes.ok).toBe(false);
    expect(dirtyRes.dirtyWorkingTree).toBe(true);

    // Clean up dirty file and verify valid structured review report
    fs.unlinkSync(path.join(repoDir, "dirty.txt"));
    spawnFn.mockResolvedValueOnce({
      exitCode: 0,
      stdout: JSON.stringify({
        approved: false,
        findings: ["Missing error handling in handler"],
        summary: "1 blocking finding",
      }),
      stderr: "",
    });
    const cleanRes = await cdx.runPhase({
      phase: "review",
      workspaceDir: repoDir,
      specPath: "docs/superpowers/specs/demo.md",
      allowedToolsProfile: "read_only",
      maxWallClockSec: 60,
      freshContext: true,
    });
    expect(cleanRes.ok).toBe(true);
    const report = assertStructuredReviewReport(cleanRes);
    expect(report.approved).toBe(false);
    expect(report.findings).toEqual(["Missing error handling in handler"]);
  });

  it("drops unsupported --fresh flag on CodexAdapter for codex v0.177.3+ compatibility", async () => {
    const spawnFn = vi
      .fn<SpawnFn>()
      .mockResolvedValue({ exitCode: 0, stdout: '{"approved":true,"findings":[],"summary":"ok"}', stderr: "" });
    const cdx = new CodexAdapter({ spawnFn });

    await cdx.runPhase({
      phase: "review",
      workspaceDir: "/tmp/app",
      specPath: "docs/superpowers/specs/demo.md",
      allowedToolsProfile: "read_only",
      maxWallClockSec: 120,
      freshContext: true,
    });

    const args = spawnFn.mock.calls[0][1];
    expect(args.slice(0, 3)).toEqual(["exec", "--sandbox", "read-only"]);
    expect(args).not.toContain("--fresh");
  });

  it("supports REVIEW_MODE=isolated_subagent with read_only + freshContext while rejecting non-subagent harness", () => {
    const cfg = loadConfig({
      ERIC_OPEN_ID: "ou_test_eric",
      REVIEW_MODE: "isolated_subagent",
    });
    expect(cfg.reviewMode).toBe("isolated_subagent");

    const agy = new AntigravityAdapter({ spawnFn: vi.fn() });
    const cdx = new CodexAdapter({ spawnFn: vi.fn() });
    const onlyAgy = new Map<string, HarnessAdapter>([["antigravity", agy]]);
    const onlyCdx = new Map<string, HarnessAdapter>([["codex", cdx]]);

    const isolated = selectHarnessForPhase("review", "antigravity", onlyAgy, {
      reviewMode: "isolated_subagent",
    });
    expect(isolated.adapter.id).toBe("antigravity");
    expect(isolated.enforcedProfile).toBe("read_only");
    expect(isolated.freshContext).toBe(true);

    expect(() =>
      selectHarnessForPhase("review", "codex", onlyCdx, {
        reviewMode: "isolated_subagent",
      }),
    ).toThrow(/subagent/i);

    expect(() =>
      selectHarnessForPhase("review", "antigravity", onlyAgy, {
        reviewMode: "cross_harness",
      }),
    ).toThrow(/same-harness fallback/i);
  });
});
