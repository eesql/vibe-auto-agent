import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  runPilotPreflight,
  type PilotPreflightResult,
  type PreflightOptions,
} from "./pilot-preflight.js";

export interface OnboardOptions {
  appId: string;
  repoDir: string;
  apply?: boolean;
  runPreflight?: (opts: PreflightOptions) => Promise<PilotPreflightResult>;
}

export interface OnboardResult {
  appId: string;
  repoDir: string;
  apply: boolean;
  missingFiles: string[];
  createdFiles: string[];
  preflight: PilotPreflightResult;
}

const SPEC_STUB = (appId: string) => `# Application Living Spec (\`${appId}\`)

> 由 \`vibe-auto-agent\` 维护的应用级活规格基线。发布完成后通过 \`vibe-spec-backfill\` 幂等回填。

## 1. 核心业务模块与角色

- TODO: 补充应用模块与角色权限矩阵。

## 2. E2E 关键验收断言

- TODO: 补充核心页面加载与零控制台报错断言。
`;

const PREPARE_DEV_ENV_TEMPLATE = `#!/usr/bin/env node
// Fail-closed local dev environment bootstrapper for Miaoda apps.
import { execFileSync } from "node:child_process";

const appId = process.env.SPARK_APP_ID;
if (!appId) {
  console.error("ERROR: SPARK_APP_ID is required");
  process.exit(1);
}

try {
  execFileSync("lark-cli", ["apps", "+env-pull", "--app-id", appId, "--environment", "dev"], {
    stdio: "inherit",
  });
} catch (err) {
  console.error("ERROR: fail-closed env-pull failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
}
`;

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Multi-app onboarding helper (dry-run by default).
 * Checks for `docs/spec.md` and fail-closed `scripts/prepare-dev-env.js`,
 * creates stubs when `apply: true`, and runs P1-P4 preflight checks.
 */
export async function onboardApp(opts: OnboardOptions): Promise<OnboardResult> {
  const apply = Boolean(opts.apply);
  const repoDir = path.resolve(opts.repoDir);
  const specRel = "docs/spec.md";
  const envRel = "scripts/prepare-dev-env.js";

  const missingFiles: string[] = [];
  const createdFiles: string[] = [];

  const specPath = path.join(repoDir, specRel);
  if (!(await fileExists(specPath))) {
    missingFiles.push(specRel);
    if (apply) {
      await fs.mkdir(path.dirname(specPath), { recursive: true });
      await fs.writeFile(specPath, SPEC_STUB(opts.appId), "utf8");
      createdFiles.push(specRel);
    }
  }

  const envPath = path.join(repoDir, envRel);
  if (!(await fileExists(envPath))) {
    missingFiles.push(envRel);
    if (apply) {
      await fs.mkdir(path.dirname(envPath), { recursive: true });
      await fs.writeFile(envPath, PREPARE_DEV_ENV_TEMPLATE, {
        encoding: "utf8",
        mode: 0o755,
      });
      createdFiles.push(envRel);
    }
  }

  const preflightFn = opts.runPreflight ?? runPilotPreflight;
  const preflight = await preflightFn({ appId: opts.appId, cwd: repoDir });

  return {
    appId: opts.appId,
    repoDir,
    apply,
    missingFiles,
    createdFiles,
    preflight,
  };
}

const isCliEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isCliEntry) {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const positional = args.filter((a) => !a.startsWith("--"));
  const [appId, repoDir] = positional;
  if (!appId || !repoDir) {
    console.error("Usage: node dist/scripts/onboard-app.js <app_id> <repo_dir> [--apply]");
    process.exit(1);
  }
  onboardApp({ appId, repoDir, apply })
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.preflight.passed ? 0 : 1);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
