import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { E2EAssertion } from "../docs/spec-contract.js";
import { runLarkCli, type ExecFn } from "../lark/cli-runner.js";

export interface PrepareDevEnvRequest {
  workspaceDir: string;
  appId: string;
}

export interface PrepareDevEnvResult {
  prepared: true;
  appId: string;
  envLocalPath: string;
  dbEnv: "dev";
}

export interface PrepareDevEnvDeps {
  parentEnv?: NodeJS.ProcessEnv;
  execFn?: ExecFn;
  pullEnv?: (req: PrepareDevEnvRequest) => Promise<void>;
  getChangedFiles?: (workspaceDir: string) => Promise<string[]>;
  readEnvLocal?: (envLocalPath: string) => Promise<string>;
}

export interface DevServerHandle {
  stop: () => Promise<void>;
}

export interface BrowserControlLike {
  enabled: boolean;
  fill: (value: string) => Promise<void>;
  click: () => Promise<void>;
  press: (key: string) => Promise<void>;
  value: () => Promise<string>;
}

export interface BrowserPageLike {
  goto: (url: string) => Promise<void>;
  url: () => string;
  bodyText: () => Promise<string>;
  screenshot: (filePath: string) => Promise<void>;
  findControl: (verb: string, arg: string) => Promise<BrowserControlLike | null>;
  networkEventCount: () => number;
}

export interface AssertionCheckResult {
  route: string;
  action?: string;
  passed: boolean;
  error?: string;
  screenshotPath?: string;
}

export interface BrowserChecksResult {
  assertionResults: AssertionCheckResult[];
  consoleErrors: string[];
  screenshotPaths: string[];
}

export interface LocalE2ERequest {
  workspaceDir: string;
  appId: string;
  baseUrl: string;
  assertions: E2EAssertion[];
  outputDir: string;
}

export interface VisualEvidencePackage {
  passed: boolean;
  appId: string;
  dbEnv: "dev";
  consoleErrors: string[];
  assertionResults: AssertionCheckResult[];
  screenshotPaths: string[];
  dbEnvDiffSummary: string;
  manifestPath: string;
}

export interface LocalE2EDeps extends PrepareDevEnvDeps {
  prepareDevEnv?: (req: PrepareDevEnvRequest) => Promise<PrepareDevEnvResult>;
  startDevServer?: (workspaceDir: string) => Promise<DevServerHandle>;
  waitForReady?: (baseUrl: string) => Promise<void>;
  runBrowserChecks?: (req: LocalE2ERequest) => Promise<BrowserChecksResult>;
  runDbDiff?: (req: { workspaceDir: string; appId: string }) => Promise<string>;
}

const PARENT_DB_OVERRIDE_KEYS = [
  "APP_DB_ENV",
  "DB_ENV",
  "DATABASE_URL",
  "DB_URL",
  "POSTGRES_URL",
] as const;

const APP_ID_KEYS = ["APP_ID", "LARK_APP_ID", "MIAODA_APP_ID"] as const;

function parseEnvContent(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    map.set(key, val);
  }
  return map;
}

function isOnlineOrProdValue(value: string): boolean {
  return /(?:^|[^a-z])(online|prod|production)(?:$|[^a-z])/i.test(value);
}

/**
 * Ensures .env.local explicitly targets the dev DB and never points to online/prod.
 */
export function assertEnvLocalTargetsDevDb(envLocalContent: string): void {
  const env = parseEnvContent(envLocalContent);
  const appDbEnv = env.get("APP_DB_ENV") ?? env.get("DB_ENV");

  if (appDbEnv !== undefined && appDbEnv.toLowerCase() !== "dev") {
    throw new Error(
      `Refusing local E2E: .env.local DB environment is "${appDbEnv}", expected dev`,
    );
  }

  for (const key of ["DATABASE_URL", "DB_URL", "POSTGRES_URL", "PGHOST"]) {
    const val = env.get(key);
    if (val && isOnlineOrProdValue(val)) {
      throw new Error(
        `Refusing local E2E: .env.local ${key} points to non-dev target ("${val}")`,
      );
    }
  }

  const dbUrl = env.get("DATABASE_URL") ?? env.get("DB_URL") ?? env.get("POSTGRES_URL");
  const hasDevMarker =
    appDbEnv?.toLowerCase() === "dev" ||
    (dbUrl !== undefined && /\b(dev|localhost|127\.0\.0\.1)\b/i.test(dbUrl));

  if (!hasDevMarker) {
    throw new Error(
      "Refusing local E2E: .env.local is missing explicit dev DB marker (APP_DB_ENV=dev)",
    );
  }
}

async function defaultGetChangedFiles(workspaceDir: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["status", "--porcelain"],
      { cwd: workspaceDir },
      (err, stdout) => {
        if (err) {
          reject(new Error(`Failed to inspect git status in ${workspaceDir}: ${err.message}`));
          return;
        }
        const files = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => line.replace(/^[MADRCU?!\s]+/, "").trim());
        resolve(files);
      },
    );
  });
}

function isEnvFile(filePath: string): boolean {
  const base = path.basename(filePath);
  return base === ".env" || base.startsWith(".env.");
}

/**
 * Fail-closed preparation of local dev environment before starting any service:
 * 1. Validates target appId
 * 2. Rejects parent environment overrides that dev-local.js would inherit
 * 3. Runs a single lark-cli apps +env-pull (bypassing @latest skills sync)
 * 4. Fails closed if workspace has changed non-env code
 * 5. Verifies .env.local targets dev DB and matching appId
 */
export async function prepareDevEnv(
  req: PrepareDevEnvRequest,
  opts: PrepareDevEnvDeps = {},
): Promise<PrepareDevEnvResult> {
  if (!req.appId || !req.appId.startsWith("app_")) {
    throw new Error(`Unknown target appId: "${req.appId}"`);
  }

  const parentEnv = opts.parentEnv ?? process.env;
  for (const key of PARENT_DB_OVERRIDE_KEYS) {
    if (parentEnv[key]) {
      throw new Error(
        `Parent environment conflict: ${key} is set in parent env and would override .env.local`,
      );
    }
  }
  for (const key of APP_ID_KEYS) {
    const val = parentEnv[key];
    if (val && val !== req.appId) {
      throw new Error(
        `Parent environment conflict: ${key}="${val}" does not match target "${req.appId}"`,
      );
    }
  }

  if (opts.pullEnv) {
    await opts.pullEnv(req);
  } else {
    await runLarkCli(
      ["apps", "+env-pull", "--app-id", req.appId, "--environment", "dev"],
      { identity: "user", cwd: req.workspaceDir, execFn: opts.execFn },
    );
  }

  const changedFiles = opts.getChangedFiles
    ? await opts.getChangedFiles(req.workspaceDir)
    : await defaultGetChangedFiles(req.workspaceDir);
  const nonEnvChanges = changedFiles.filter((f) => !isEnvFile(f));
  if (nonEnvChanges.length > 0) {
    throw new Error(
      `Refusing dev startup: changed code detected in workspace (${nonEnvChanges.join(", ")})`,
    );
  }

  const envLocalPath = path.join(req.workspaceDir, ".env.local");
  const envLocalContent = opts.readEnvLocal
    ? await opts.readEnvLocal(envLocalPath)
    : await fs.promises.readFile(envLocalPath, "utf8");

  assertEnvLocalTargetsDevDb(envLocalContent);

  const parsedEnv = parseEnvContent(envLocalContent);
  for (const key of APP_ID_KEYS) {
    const val = parsedEnv.get(key);
    if (val && val !== req.appId) {
      throw new Error(
        `Unknown target mismatch: .env.local ${key}="${val}" != "${req.appId}"`,
      );
    }
  }

  return {
    prepared: true,
    appId: req.appId,
    envLocalPath,
    dbEnv: "dev",
  };
}

function buildSanitizedChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of PARENT_DB_OVERRIDE_KEYS) {
    delete env[key];
  }
  env.NO_ENV_PULL = "1";
  env.SKIP_ENV_PULL = "1";
  env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = "1";
  env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = "1";
  return env;
}

async function defaultStartDevServer(workspaceDir: string): Promise<DevServerHandle> {
  const child = spawn("npm", ["run", "dev"], {
    cwd: workspaceDir,
    env: buildSanitizedChildEnv(),
    stdio: "ignore",
    detached: true,
  });

  return {
    stop: async () => {
      if (child.pid === undefined || child.killed) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          return;
        }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
          } catch {
            // Process already exited.
          }
          resolve();
        }, 2000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

async function defaultWaitForReady(baseUrl: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(baseUrl);
      if (res.status < 500) {
        return;
      }
    } catch {
      // Server not listening yet.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Dev server did not become ready at ${baseUrl} within ${timeoutMs}ms`);
}

function parseAction(action: string): { verb: string; arg: string } {
  const colonIdx = action.indexOf(":");
  if (colonIdx !== -1) {
    return {
      verb: action.slice(0, colonIdx).trim().toLowerCase(),
      arg: action.slice(colonIdx + 1).trim(),
    };
  }
  const spaceIdx = action.indexOf(" ");
  if (spaceIdx !== -1) {
    return {
      verb: action.slice(0, spaceIdx).trim().toLowerCase(),
      arg: action.slice(spaceIdx + 1).trim(),
    };
  }
  return { verb: action.trim().toLowerCase(), arg: "" };
}

/**
 * Executes a single E2EAssertion against a BrowserPageLike, failing inert or
 * disabled interactive controls even when static text matches expectText.
 */
export async function executeAssertionOnPage(
  page: BrowserPageLike,
  baseUrl: string,
  assertion: E2EAssertion,
  screenshotPath: string,
): Promise<AssertionCheckResult> {
  const targetUrl = new URL(assertion.route, baseUrl).toString();
  await page.goto(targetUrl);

  if (assertion.action) {
    const { verb, arg } = parseAction(assertion.action);
    const control = await page.findControl(verb, arg);
    if (!control || !control.enabled) {
      return {
        route: assertion.route,
        action: assertion.action,
        passed: false,
        error: `Inert or disabled control for action "${assertion.action}"`,
      };
    }

    const beforeUrl = page.url();
    const beforeText = await page.bodyText();
    const beforeNet = page.networkEventCount();

    if (verb === "filter" || verb === "search" || verb === "fill" || verb === "type") {
      await control.fill(arg);
      await control.press("Enter");
    } else {
      await control.click();
    }

    const afterUrl = page.url();
    const afterText = await page.bodyText();
    const afterNet = page.networkEventCount();

    const observedChange =
      afterUrl !== beforeUrl || afterText !== beforeText || afterNet > beforeNet;

    if (!observedChange) {
      return {
        route: assertion.route,
        action: assertion.action,
        passed: false,
        error: `Inert control: action "${assertion.action}" produced no DOM, URL, or network change`,
      };
    }
  }

  const finalBody = await page.bodyText();
  if (!finalBody.includes(assertion.expectText)) {
    return {
      route: assertion.route,
      ...(assertion.action ? { action: assertion.action } : {}),
      passed: false,
      error: `Expected text "${assertion.expectText}" not found on ${assertion.route}`,
    };
  }

  await page.screenshot(screenshotPath);
  return {
    route: assertion.route,
    ...(assertion.action ? { action: assertion.action } : {}),
    passed: true,
    screenshotPath,
  };
}

async function runPlaywrightBrowserChecks(
  req: LocalE2ERequest,
): Promise<BrowserChecksResult> {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  const consoleErrors: string[] = [];
  const assertionResults: AssertionCheckResult[] = [];
  const screenshotPaths: string[] = [];

  try {
    const page = await browser.newPage();
    let netCount = 0;
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => {
      consoleErrors.push(err.message);
    });
    page.on("request", () => {
      netCount += 1;
    });

    const pageAdapter: BrowserPageLike = {
      goto: async (url) => {
        await page.goto(url, { waitUntil: "networkidle" });
      },
      url: () => page.url(),
      bodyText: async () => (await page.locator("body").innerText().catch(() => "")) ?? "",
      screenshot: async (filePath) => {
        await page.screenshot({ path: filePath, fullPage: true });
      },
      networkEventCount: () => netCount,
      findControl: async (verb, arg) => {
        const selector =
          verb === "filter" || verb === "search"
            ? 'input[type="search"], [role="searchbox"], input[placeholder*="搜" i], input[placeholder*="filter" i], input[placeholder*="search" i], input[type="text"]'
            : verb === "fill" || verb === "type"
              ? "input:not([type=hidden]), textarea"
              : arg
                ? `button:has-text("${arg}"), [role="button"]:has-text("${arg}"), a:has-text("${arg}"), input[type="submit"]`
                : 'button[type="submit"], input[type="submit"], button';

        const locator = page.locator(selector).first();
        if ((await locator.count()) === 0) return null;
        const enabled = await locator.isEnabled().catch(() => false);
        return {
          enabled,
          fill: async (val) => locator.fill(val),
          click: async () => locator.click(),
          press: async (key) => locator.press(key),
          value: async () => locator.inputValue().catch(() => ""),
        };
      },
    };

    for (let i = 0; i < req.assertions.length; i++) {
      const assertion = req.assertions[i];
      const safeName =
        assertion.route.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") ||
        `route_${i}`;
      const screenshotPath = path.join(req.outputDir, `${i + 1}-${safeName}.png`);
      const res = await executeAssertionOnPage(pageAdapter, req.baseUrl, assertion, screenshotPath);
      assertionResults.push(res);
      if (res.screenshotPath) {
        screenshotPaths.push(res.screenshotPath);
      }
    }
  } finally {
    await browser.close();
  }

  return { assertionResults, consoleErrors, screenshotPaths };
}

/**
 * Orchestrates fail-closed dev env verification, guarded local dev server lifecycle,
 * Playwright headless E2E assertions, +db-env-diff, and manifest.json evidence packaging.
 */
export async function runLocalE2EAndPackage(
  req: LocalE2ERequest,
  opts: LocalE2EDeps = {},
): Promise<VisualEvidencePackage> {
  await fs.promises.mkdir(req.outputDir, { recursive: true });

  const shouldPrepare = Boolean(opts.prepareDevEnv || opts.pullEnv || !opts.runBrowserChecks);
  if (shouldPrepare) {
    if (opts.prepareDevEnv) {
      await opts.prepareDevEnv({ workspaceDir: req.workspaceDir, appId: req.appId });
    } else {
      await prepareDevEnv({ workspaceDir: req.workspaceDir, appId: req.appId }, opts);
    }
  } else {
    const envLocalPath = path.join(req.workspaceDir, ".env.local");
    const envLocalContent = opts.readEnvLocal
      ? await opts.readEnvLocal(envLocalPath)
      : await fs.promises.readFile(envLocalPath, "utf8");
    assertEnvLocalTargetsDevDb(envLocalContent);
  }

  const shouldManageServer = Boolean(opts.startDevServer || !opts.runBrowserChecks);
  let browserResult: BrowserChecksResult;

  if (shouldManageServer) {
    const startServer = opts.startDevServer ?? defaultStartDevServer;
    const waitReady = opts.waitForReady ?? defaultWaitForReady;
    const server = await startServer(req.workspaceDir);
    try {
      await waitReady(req.baseUrl);
      browserResult = opts.runBrowserChecks
        ? await opts.runBrowserChecks(req)
        : await runPlaywrightBrowserChecks(req);
    } finally {
      await server.stop();
    }
  } else {
    browserResult = await opts.runBrowserChecks!(req);
  }

  const dbEnvDiffSummary = opts.runDbDiff
    ? await opts.runDbDiff({ workspaceDir: req.workspaceDir, appId: req.appId })
    : JSON.stringify(
        await runLarkCli(
          ["apps", "+db-env-diff", "--app-id", req.appId],
          { identity: "user", cwd: req.workspaceDir, execFn: opts.execFn },
        ),
      );

  const allAssertionsPassed = browserResult.assertionResults.every((r) => r.passed);
  const passed = allAssertionsPassed && browserResult.consoleErrors.length === 0;

  const manifestPath = path.join(req.outputDir, "manifest.json");
  const manifestPayload = {
    appId: req.appId,
    dbEnv: "dev" as const,
    passed,
    consoleErrors: browserResult.consoleErrors,
    assertionResults: browserResult.assertionResults,
    screenshotPaths: browserResult.screenshotPaths,
    dbEnvDiffSummary,
    generatedAt: new Date().toISOString(),
  };
  await fs.promises.writeFile(manifestPath, JSON.stringify(manifestPayload, null, 2), "utf8");

  return {
    passed,
    appId: req.appId,
    dbEnv: "dev",
    consoleErrors: browserResult.consoleErrors,
    assertionResults: browserResult.assertionResults,
    screenshotPaths: browserResult.screenshotPaths,
    dbEnvDiffSummary,
    manifestPath,
  };
}
