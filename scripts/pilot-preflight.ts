import { access, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runLarkCli } from "../src/lark/cli-runner.js";
import {
  auditFourPermissions,
  type AuditFourPermissionsResult,
  type RunCliFn,
} from "../src/spark/access-auditor.js";

export const PILOT_APP_NAME = "enterprise-prj-mgmt";
export const PILOT_APP_ID = "app_17jnvu22b33";

export interface CheckStatus {
  passed: boolean;
  detail: string;
}

export interface PreflightOptions {
  appId?: string;
  cwd?: string;
  runCli?: RunCliFn;
  coreRoles?: string[];
  checkSpecBaseline?: () => Promise<{ ok: boolean; detail: string }>;
  checkPrepareDevEnv?: () => Promise<{ ok: boolean; detail: string }>;
}

export interface PilotPreflightResult {
  passed: boolean;
  appId: string;
  appName: string;
  checks: {
    P1: CheckStatus;
    P2: CheckStatus;
    P3: CheckStatus;
    P4: CheckStatus;
  };
  missingPrerequisites: string[];
  audit?: AuditFourPermissionsResult;
}

async function defaultCheckSpecBaseline(
  cwd: string,
): Promise<{ ok: boolean; detail: string }> {
  const specPath = resolve(cwd, "docs/spec.md");
  try {
    const info = await stat(specPath);
    if (!info.isFile() || info.size === 0) {
      return { ok: false, detail: `docs/spec.md at ${specPath} is empty` };
    }
    return { ok: true, detail: `docs/spec.md present (${info.size} bytes)` };
  } catch {
    return { ok: false, detail: `docs/spec.md not found at ${specPath}` };
  }
}

async function defaultCheckPrepareDevEnv(
  cwd: string,
): Promise<{ ok: boolean; detail: string }> {
  const candidates = [
    resolve(cwd, "scripts/prepare-dev-env.ts"),
    resolve(cwd, "scripts/prepare-dev-env.js"),
    resolve(cwd, "scripts/prepare-dev-env.sh"),
  ];

  for (const candidate of candidates) {
    try {
      await access(candidate);
      const content = await readFile(candidate, "utf8");
      const hasFailClosedMarker =
        content.includes("exit") ||
        content.includes("throw") ||
        content.includes("set -e");
      if (!hasFailClosedMarker) {
        return {
          ok: false,
          detail: `${candidate} exists but lacks fail-closed error handling`,
        };
      }
      return { ok: true, detail: `prepare-dev-env found (${candidate})` };
    } catch {
      // try next candidate
    }
  }

  return {
    ok: false,
    detail:
      "prepare-dev-env script not found (expected scripts/prepare-dev-env.{ts,js,sh})",
  };
}

function unwrapAuthStatus(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  if (obj.ok === true && obj.data && typeof obj.data === "object") {
    return obj.data as Record<string, unknown>;
  }
  return obj;
}

function extractDbEnvNames(raw: unknown): Set<string> {
  const names = new Set<string>();
  if (!raw || typeof raw !== "object") return names;
  const obj = raw as Record<string, unknown>;
  const data =
    obj.ok === true && obj.data && typeof obj.data === "object"
      ? (obj.data as Record<string, unknown>)
      : obj;
  const list = Array.isArray(data.items)
    ? data.items
    : Array.isArray(data.envs)
      ? data.envs
      : Array.isArray(data.list)
        ? data.list
        : [];
  for (const item of list) {
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      for (const key of ["name", "env", "env_name", "id"]) {
        if (typeof rec[key] === "string" && rec[key]) {
          names.add((rec[key] as string).toLowerCase());
        }
      }
    } else if (typeof item === "string") {
      names.add(item.toLowerCase());
    }
  }
  return names;
}

/**
 * Read-only P1-P4 preflight verifier for enterprise-prj-mgmt (app_17jnvu22b33).
 * Reports missing prerequisites without modifying live state.
 */
export async function runPilotPreflight(
  opts: PreflightOptions = {},
): Promise<PilotPreflightResult> {
  const appId = opts.appId ?? PILOT_APP_ID;
  const cwd = opts.cwd ?? process.cwd();
  const runCli: RunCliFn =
    opts.runCli ?? ((args) => runLarkCli(args, { identity: "user", cwd }));
  const missingPrerequisites: string[] = [];

  // P1: docs/spec.md baseline
  const specCheck = opts.checkSpecBaseline
    ? await opts.checkSpecBaseline()
    : await defaultCheckSpecBaseline(cwd);
  const p1: CheckStatus = { passed: specCheck.ok, detail: specCheck.detail };
  if (!p1.passed) {
    missingPrerequisites.push(`P1: ${p1.detail}`);
  }

  // P2: auth status --json (identities.user.tokenStatus === "valid" & refreshExpiresAt)
  let p2: CheckStatus;
  try {
    const authRaw = await runCli(["auth", "status", "--json"]);
    const authData = unwrapAuthStatus(authRaw);
    const identities =
      authData.identities && typeof authData.identities === "object"
        ? (authData.identities as Record<string, unknown>)
        : {};
    const user =
      identities.user && typeof identities.user === "object"
        ? (identities.user as Record<string, unknown>)
        : {};
    const tokenStatus = user.tokenStatus;
    const refreshExpiresAt = user.refreshExpiresAt;

    if (tokenStatus !== "valid") {
      p2 = {
        passed: false,
        detail: `identities.user.tokenStatus is "${String(tokenStatus ?? "missing")}" (expected "valid")`,
      };
    } else if (!refreshExpiresAt) {
      p2 = {
        passed: false,
        detail: "identities.user.refreshExpiresAt is missing (offline_access required)",
      };
    } else {
      p2 = {
        passed: true,
        detail: `user token valid, refreshExpiresAt=${String(refreshExpiresAt)}`,
      };
    }
  } catch (err) {
    p2 = {
      passed: false,
      detail: `auth status check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!p2.passed) {
    missingPrerequisites.push(`P2: ${p2.detail}`);
  }

  // P3: dev/online DB envs & fail-closed prepare-dev-env check
  let p3: CheckStatus;
  try {
    const dbRaw = await runCli(["apps", "+db-env-list", "--app-id", appId]);
    const envNames = extractDbEnvNames(dbRaw);
    const hasDev = envNames.has("dev");
    const hasOnline = envNames.has("online");

    const prepCheck = opts.checkPrepareDevEnv
      ? await opts.checkPrepareDevEnv()
      : await defaultCheckPrepareDevEnv(cwd);

    const issues: string[] = [];
    if (!hasDev) issues.push("missing 'dev' DB env");
    if (!hasOnline) issues.push("missing 'online' DB env");
    if (!prepCheck.ok) issues.push(prepCheck.detail);

    if (issues.length > 0) {
      p3 = { passed: false, detail: issues.join("; ") };
    } else {
      p3 = {
        passed: true,
        detail: `dev & online DB envs present; ${prepCheck.detail}`,
      };
    }
  } catch (err) {
    p3 = {
      passed: false,
      detail: `DB env / prepare-dev-env check failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!p3.passed) {
    missingPrerequisites.push(`P3: ${p3.detail}`);
  }

  // P4: Read-only four-permission baseline audit
  let p4: CheckStatus;
  let audit: AuditFourPermissionsResult | undefined;
  try {
    audit = await auditFourPermissions(appId, {
      runCli,
      isLiveApp: true,
      coreRoles: opts.coreRoles,
    });
    if (audit.passed) {
      p4 = {
        passed: true,
        detail: `Four-permission audit passed (${audit.roles.length} roles, scope=${audit.accessScope.scope})`,
      };
    } else {
      const criticalMessages = audit.findings
        .filter((f) => f.severity === "critical")
        .map((f) => f.message)
        .join("; ");
      p4 = {
        passed: false,
        detail: `Four-permission audit failed: ${criticalMessages}`,
      };
    }
  } catch (err) {
    p4 = {
      passed: false,
      detail: `Four-permission audit error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!p4.passed) {
    missingPrerequisites.push(`P4: ${p4.detail}`);
  }

  const passed = p1.passed && p2.passed && p3.passed && p4.passed;

  return {
    passed,
    appId,
    appName: PILOT_APP_NAME,
    checks: { P1: p1, P2: p2, P3: p3, P4: p4 },
    missingPrerequisites,
    audit,
  };
}

async function main(): Promise<void> {
  const appId = process.argv[2] ?? PILOT_APP_ID;
  const result = await runPilotPreflight({ appId });
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) {
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
