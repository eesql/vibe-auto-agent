import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  assertEnvLocalTargetsDevDb,
  prepareDevEnv,
  runLocalE2EAndPackage,
  executeAssertionOnPage,
  type BrowserPageLike,
} from "../../src/verify/local-e2e.js";
import { runOfflineGate } from "../../src/verify/offline-gate.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Offline Gate & Local E2E", () => {
  it("blocks local E2E if .env.local points to online DB", () => {
    expect(() =>
      assertEnvLocalTargetsDevDb("DATABASE_URL=postgres://online-prod:5432/app\nAPP_DB_ENV=online"),
    ).toThrow(/dev/i);
    expect(() =>
      assertEnvLocalTargetsDevDb("DATABASE_URL=postgres://dev-db:5432/app\nAPP_DB_ENV=dev"),
    ).not.toThrow();
  });

  it("fails E2E package when browser console error count > 0", async () => {
    const outDir = makeTempDir("vibe-e2e-console-");
    const pkg = await runLocalE2EAndPackage(
      {
        workspaceDir: "/tmp/app",
        appId: "app_17jnvu22b33",
        baseUrl: "http://127.0.0.1:3000",
        assertions: [{ route: "/projects", expectText: "项目台账", consoleErrors: 0 }],
        outputDir: outDir,
      },
      {
        readEnvLocal: async () => "APP_DB_ENV=dev",
        runBrowserChecks: async () => ({
          assertionResults: [{ route: "/projects", passed: true }],
          consoleErrors: ["TypeError: cannot read properties of undefined"],
          screenshotPaths: [path.join(outDir, "projects.png")],
        }),
        runDbDiff: async () => "no schema diff",
      },
    );
    expect(pkg.passed).toBe(false);
    expect(pkg.consoleErrors).toHaveLength(1);
    expect(pkg.dbEnvDiffSummary).toBe("no schema diff");
    expect(fs.existsSync(pkg.manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(pkg.manifestPath, "utf8"));
    expect(manifest.passed).toBe(false);
    expect(manifest.consoleErrors).toHaveLength(1);
    expect(manifest.dbEnvDiffSummary).toBe("no schema diff");
  });

  it("runs lint, build:prod, test and triggers linux-x64 lock check when package.json changed", async () => {
    const execFn = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "" });
    const res = await runOfflineGate("/tmp/app", { packageJsonChanged: true, execFn });
    expect(res.passed).toBe(true);
    const cmds = execFn.mock.calls.map((c) => `${c[0]} ${c[1].join(" ")}`);
    expect(cmds).toContain("npm run lint");
    expect(cmds).toContain("npm run build:prod");
    expect(cmds).toContain("npm test");
    expect(cmds.some((c) => c.includes("gen-linux-lock.sh"))).toBe(true);
  });
});

describe("Offline Gate failure & skip-lock behavior", () => {
  it("skips linux-x64 lock check when package.json did not change and stops on first failing step", async () => {
    const execFn = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 0, stdout: "lint ok", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "build failed" });

    const res = await runOfflineGate("/tmp/app", { packageJsonChanged: false, execFn });
    expect(res.passed).toBe(false);
    expect(res.failedStep).toBe("build:prod");
    expect(res.steps).toHaveLength(2);
    expect(execFn).toHaveBeenCalledTimes(2);
  });
});

describe("Fail-closed prepareDevEnv & guarded launcher regressions", () => {
  it("fails closed when +env-pull fails before any service starts", async () => {
    const startServer = vi.fn();
    await expect(
      prepareDevEnv(
        { workspaceDir: "/tmp/app", appId: "app_17jnvu22b33" },
        {
          parentEnv: {},
          pullEnv: async () => {
            throw new Error("lark-cli +env-pull failed");
          },
        },
      ),
    ).rejects.toThrow(/env-pull/i);
    expect(startServer).not.toHaveBeenCalled();
  });

  it("fails closed on parent environment conflicts that dev-local.js would inherit", async () => {
    const pullEnv = vi.fn();
    await expect(
      prepareDevEnv(
        { workspaceDir: "/tmp/app", appId: "app_17jnvu22b33" },
        {
          parentEnv: { DATABASE_URL: "postgres://online-prod:5432/app" },
          pullEnv,
        },
      ),
    ).rejects.toThrow(/parent/i);
    expect(pullEnv).not.toHaveBeenCalled();

    await expect(
      prepareDevEnv(
        { workspaceDir: "/tmp/app", appId: "app_17jnvu22b33" },
        {
          parentEnv: { APP_ID: "app_other" },
          pullEnv,
        },
      ),
    ).rejects.toThrow(/parent/i);
    expect(pullEnv).not.toHaveBeenCalled();
  });

  it("fails closed when non-env code files are modified in workspace", async () => {
    await expect(
      prepareDevEnv(
        { workspaceDir: "/tmp/app", appId: "app_17jnvu22b33" },
        {
          parentEnv: {},
          pullEnv: async () => {},
          getChangedFiles: async () => ["src/server/index.ts", ".env.local"],
          readEnvLocal: async () => "APP_ID=app_17jnvu22b33\nAPP_DB_ENV=dev",
        },
      ),
    ).rejects.toThrow(/changed code/i);
  });

  it("fails closed on unknown target or mismatched appId in .env.local", async () => {
    await expect(
      prepareDevEnv(
        { workspaceDir: "/tmp/app", appId: "" },
        { parentEnv: {} },
      ),
    ).rejects.toThrow(/target/i);

    await expect(
      prepareDevEnv(
        { workspaceDir: "/tmp/app", appId: "app_17jnvu22b33" },
        {
          parentEnv: {},
          pullEnv: async () => {},
          getChangedFiles: async () => [],
          readEnvLocal: async () => "APP_ID=app_wrong\nAPP_DB_ENV=dev",
        },
      ),
    ).rejects.toThrow(/target|app_id/i);
  });

  it("separates single +env-pull from guarded launcher (no second pull) and always stops child processes", async () => {
    const outDir = makeTempDir("vibe-e2e-cleanup-");
    const callOrder: string[] = [];
    const stopServer = vi.fn(async () => {
      callOrder.push("stopServer");
    });

    await expect(
      runLocalE2EAndPackage(
        {
          workspaceDir: "/tmp/app",
          appId: "app_17jnvu22b33",
          baseUrl: "http://127.0.0.1:3000",
          assertions: [{ route: "/projects", expectText: "项目台账", consoleErrors: 0 }],
          outputDir: outDir,
        },
        {
          parentEnv: {},
          pullEnv: async () => {
            callOrder.push("pullEnv");
          },
          getChangedFiles: async () => [],
          readEnvLocal: async () => "APP_ID=app_17jnvu22b33\nAPP_DB_ENV=dev",
          startDevServer: async () => {
            callOrder.push("startDevServer");
            return { stop: stopServer };
          },
          waitForReady: async () => {
            callOrder.push("waitForReady");
          },
          runBrowserChecks: async () => {
            callOrder.push("runBrowserChecks");
            throw new Error("browser crashed");
          },
          runDbDiff: async () => "no diff",
        },
      ),
    ).rejects.toThrow(/browser crashed/);

    expect(callOrder).toEqual([
      "pullEnv",
      "startDevServer",
      "waitForReady",
      "runBrowserChecks",
      "stopServer",
    ]);
    expect(stopServer).toHaveBeenCalledTimes(1);
  });
});

describe("Interactive filter & form assertions fail inert controls even with matching static text", () => {
  it("fails an inert filter control even when expectText is already present on the page", async () => {
    const page: BrowserPageLike = {
      goto: vi.fn(async () => {}),
      url: () => "http://127.0.0.1:3000/projects",
      bodyText: vi.fn(async () => "项目台账 静态文本"),
      screenshot: vi.fn(async () => {}),
      findControl: vi.fn(async () => ({
        enabled: true,
        fill: vi.fn(async () => {}),
        click: vi.fn(async () => {}),
        press: vi.fn(async () => {}),
        value: vi.fn(async () => "Alpha"),
      })),
      networkEventCount: () => 0,
    };

    const result = await executeAssertionOnPage(
      page,
      "http://127.0.0.1:3000",
      {
        route: "/projects",
        action: "filter:Alpha",
        expectText: "项目台账",
        consoleErrors: 0,
      },
      "/tmp/projects.png",
    );

    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/inert/i);
  });

  it("fails an inert form/submit button even when expectText is already present on the page", async () => {
    const page: BrowserPageLike = {
      goto: vi.fn(async () => {}),
      url: () => "http://127.0.0.1:3000/projects",
      bodyText: vi.fn(async () => "项目台账 新建项目"),
      screenshot: vi.fn(async () => {}),
      findControl: vi.fn(async () => ({
        enabled: false,
        fill: vi.fn(async () => {}),
        click: vi.fn(async () => {}),
        press: vi.fn(async () => {}),
        value: vi.fn(async () => ""),
      })),
      networkEventCount: () => 0,
    };

    const result = await executeAssertionOnPage(
      page,
      "http://127.0.0.1:3000",
      {
        route: "/projects",
        action: "submit:新建项目",
        expectText: "项目台账",
        consoleErrors: 0,
      },
      "/tmp/submit.png",
    );

    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/inert|disabled/i);
  });

  it("passes a working filter action when DOM updates and expectText matches", async () => {
    let filtered = false;
    const page: BrowserPageLike = {
      goto: vi.fn(async () => {}),
      url: () => "http://127.0.0.1:3000/projects",
      bodyText: vi.fn(async () => (filtered ? "项目台账 Alpha-Result" : "项目台账 All-Items")),
      screenshot: vi.fn(async () => {}),
      findControl: vi.fn(async () => ({
        enabled: true,
        fill: vi.fn(async () => {
          filtered = true;
        }),
        click: vi.fn(async () => {}),
        press: vi.fn(async () => {}),
        value: vi.fn(async () => "Alpha"),
      })),
      networkEventCount: () => 1,
    };

    const result = await executeAssertionOnPage(
      page,
      "http://127.0.0.1:3000",
      {
        route: "/projects",
        action: "filter:Alpha",
        expectText: "Alpha-Result",
        consoleErrors: 0,
      },
      "/tmp/projects-filtered.png",
    );

    expect(result.passed).toBe(true);
    expect(page.screenshot).toHaveBeenCalledWith("/tmp/projects-filtered.png");
  });
});
