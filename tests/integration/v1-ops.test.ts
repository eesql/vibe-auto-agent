import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendPapercut } from "../../src/docs/papercuts.js";
import { openLedgerDb } from "../../src/ledger/db.js";
import {
  startEventDaemon,
  type EventStreamProcess,
} from "../../src/feishu/event-daemon.js";
import { collectInputs } from "../../src/intake/collector.js";
import { runCanaryCheck } from "../../src/spark/canary-watch.js";
import { buildCanaryAlertCard } from "../../src/feishu/cards.js";
import { executeOneClickRollback } from "../../src/spark/rollback.js";
import { onboardApp } from "../../scripts/onboard-app.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function createFakeEventProc(): {
  proc: EventStreamProcess;
  stdout: PassThrough;
  stderr: PassThrough;
} {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc: EventStreamProcess = {
    stdout,
    stderr,
    on: (ev, cb) => {
      emitter.on(ev, cb);
      return proc;
    },
    kill: (sig) => {
      if (sig === "SIGTERM") setImmediate(() => emitter.emit("close", 0));
      return true;
    },
  };
  return { proc, stdout, stderr };
}

function createRepoFixture(): {
  repoDir: string;
  goodCommitId: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-v1-e2e-"));
  tempDirs.push(root);
  const remoteDir = path.join(root, "miaoda.git");
  const repoDir = path.join(root, "app");

  execFileSync("git", ["init", "--bare", remoteDir], { stdio: "ignore" });
  execFileSync("git", ["init", repoDir], { stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Test User"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["checkout", "-b", "sprint/default"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["remote", "add", "miaoda", remoteDir], {
    cwd: repoDir,
    stdio: "ignore",
  });

  fs.writeFileSync(path.join(repoDir, "AGENTS.md"), "# Keep untouched\n");
  fs.writeFileSync(path.join(repoDir, "index.ts"), "export const ok = true;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "good release"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  const goodCommitId = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoDir,
    encoding: "utf8",
  }).trim();

  fs.writeFileSync(path.join(repoDir, "index.ts"), "export const ok = false;\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "bad release"], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["push", "miaoda", "sprint/default"], {
    cwd: repoDir,
    stdio: "ignore",
  });

  return { repoDir, goodCommitId };
}

describe("V1 Ops Integration Drill (Offline)", () => {
  it("runs event dedup -> IM image intake -> canary alert -> Eric rollback -> papercut -> onboard kit", async () => {
    const { repoDir, goodCommitId } = createRepoFixture();
    const runsDir = path.join(path.dirname(repoDir), "vibe-runs");

    // 1. Onboard dry-run reports missing docs/spec.md & scripts/prepare-dev-env.js
    const dryOnboard = await onboardApp({
      appId: "app_demo_v1",
      repoDir,
      apply: false,
      runPreflight: async () => ({
        passed: false,
        appId: "app_demo_v1",
        appName: "demo",
        checks: {
          P1: { passed: false, detail: "missing spec" },
          P2: { passed: true, detail: "ok" },
          P3: { passed: false, detail: "missing prepare-dev-env" },
          P4: { passed: true, detail: "ok" },
        },
        missingPrerequisites: ["docs/spec.md", "scripts/prepare-dev-env.js"],
      }),
    });
    expect(dryOnboard.createdFiles).toEqual([]);
    expect(dryOnboard.missingFiles).toContain("docs/spec.md");
    expect(dryOnboard.missingFiles).toContain("scripts/prepare-dev-env.js");

    // Apply onboarding creates baseline files without touching AGENTS.md
    const applied = await onboardApp({
      appId: "app_demo_v1",
      repoDir,
      apply: true,
      runPreflight: async () => ({
        passed: true,
        appId: "app_demo_v1",
        appName: "demo",
        checks: {
          P1: { passed: true, detail: "ok" },
          P2: { passed: true, detail: "ok" },
          P3: { passed: true, detail: "ok" },
          P4: { passed: true, detail: "ok" },
        },
        missingPrerequisites: [],
      }),
    });
    expect(applied.createdFiles).toContain("docs/spec.md");
    expect(applied.createdFiles).toContain("scripts/prepare-dev-env.js");
    expect(applied.preflight.passed).toBe(true);

    // 2. Event daemon allowlist + dedup
    const db = openLedgerDb(":memory:");
    const fakeProc = createFakeEventProc();
    const received: string[] = [];
    const daemon = startEventDaemon({
      db,
      eventKey: "im.message.receive_v1",
      allowedChatIds: ["oc_v1_group"],
      onUserMessage: async (msg) => {
        received.push(msg.text);
      },
      spawnFn: () => fakeProc.proc,
    });
    fakeProc.stderr.write("[event] ready\n");
    await daemon.ready;
    const msgLine =
      JSON.stringify({
        header: { event_id: "ev_v1_1", event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: "ou_biz" } },
          message: {
            chat_id: "oc_v1_group",
            message_id: "om_v1_1",
            message_type: "text",
            content: JSON.stringify({ text: "截图有报错" }),
          },
        },
      }) + "\n";
    fakeProc.stdout.write(msgLine + msgLine);
    await new Promise((r) => setTimeout(r, 30));
    await daemon.stop();
    expect(received).toEqual(["截图有报错"]);
    db.close();

    // 3. IM image resource download
    const bundle = await collectInputs(
      {
        taskId: "t_v1_int",
        runsDir,
        rawMessage: "截图有报错",
        imResources: [
          {
            messageId: "om_v1_1",
            fileKey: "img_v1_1",
            type: "image",
            fileName: "bug.png",
          },
        ],
      },
      {
        runCli: async (args) => {
          const out = args[args.indexOf("--output") + 1];
          fs.writeFileSync(out, "png-bytes");
          return { ok: true };
        },
      },
    );
    expect(bundle.artifactPaths.some((p) => p.endsWith("bug.png"))).toBe(true);

    // 4. Canary alert & Eric-gated one-click rollback
    const report = await runCanaryCheck(
      { appId: "app_demo_v1", releaseId: "rel_bad", windowMinutes: 5 },
      {
        runCli: async (args) =>
          args.includes("+metric-list")
            ? { ok: true, data: { error_rate: 0.2 } }
            : { ok: true, data: { logs: [{ level: "error", message: "boom" }] } },
      },
    );
    expect(report.status).toBe("alert");
    const card = buildCanaryAlertCard({
      taskId: "t_v1_int",
      appId: "app_demo_v1",
      appName: "demo",
      failedReleaseId: "rel_bad",
      lastGoodReleaseId: "rel_good",
      lastGoodCommitId: goodCommitId,
      intentHash: "hash_v1_rb",
      issuedAtMs: 1000,
      report,
    });
    expect(card.header.template).toBe("red");

    // Stage & commit newly created onboarding files so worktree is clean for rollback
    execFileSync("git", ["add", "docs/spec.md", "scripts/prepare-dev-env.js"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    execFileSync("git", ["commit", "-m", "chore: onboard baseline"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    execFileSync("git", ["push", "miaoda", "sprint/default"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    const rbResult = await executeOneClickRollback(
      {
        releaseProfile: "v1",
        taskId: "t_v1_int",
        appId: "app_demo_v1",
        appType: "full_stack",
        worktreeDir: repoDir,
        failedReleaseId: "rel_bad",
        lastGoodReleaseId: "rel_good",
        lastGoodCommitId: goodCommitId,
        ericOpenId: "ou_eric",
        expectedIntentHash: "hash_v1_rb",
        rollbackApprovalToken: {
          tokenId: "tok_v1",
          taskId: "t_v1_int",
          gate: "G4",
          approverOpenId: "ou_eric",
          intentHash: "hash_v1_rb",
          issuedAtMs: 1000,
          expiresAtMs: 60_000,
        },
      },
      {
        nowMs: () => 2000,
        runCli: async (args) =>
          args.includes("+release-create")
            ? { ok: true, data: { release_id: "rel_rb_ok" } }
            : { ok: true, data: { release: { status: "finished" } } },
      },
    );
    expect(rbResult.rehearsalOnly).toBe(false);
    expect(fs.readFileSync(path.join(repoDir, "index.ts"), "utf8")).toBe(
      "export const ok = true;\n",
    );

    // 5. Append redacted papercut without modifying AGENTS.md
    const papercutPath = await appendPapercut(repoDir, {
      taskId: "t_v1_int",
      area: "canary",
      summary: "Encountered spike with api_key=sk-secret123",
      suggestion: "Add retry backoff for upstream API",
      recordedAt: "2026-12-22T15:30:00Z",
    });
    const content = fs.readFileSync(papercutPath, "utf8");
    expect(content).toContain("[REDACTED]");
    expect(content).not.toContain("sk-secret123");
    expect(fs.readFileSync(path.join(repoDir, "AGENTS.md"), "utf8")).toBe(
      "# Keep untouched\n",
    );
  });
});
