import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertAllowlistConfigured,
  loadBotConfig,
  loadProjectsRegistry,
} from "../src/config.js";

export interface PreflightCheck {
  name: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}

function runCmd(
  bin: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 10_000 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout ?? "").trim(),
        stderr: String(stderr ?? (err ? err.message : "")).trim(),
      });
    });
  });
}

export async function runPreflight(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ ok: boolean; checks: PreflightCheck[] }> {
  const checks: PreflightCheck[] = [];
  const config = loadBotConfig(env);

  // 1. Node.js >= 22.5
  const [major, minor] = process.versions.node.split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 5);
  checks.push({
    name: "node_version",
    status: nodeOk ? "pass" : "fail",
    detail: `Node.js v${process.versions.node} (requires >= 22.5 for node:sqlite)`,
  });

  // 2. Allowlist check
  try {
    assertAllowlistConfigured(config);
    checks.push({
      name: "allowlist",
      status: "pass",
      detail: `users=${config.allowedUserIds.length}, chats=${config.allowedChatIds.length}`,
    });
  } catch (err) {
    checks.push({
      name: "allowlist",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 3. projects.json validation
  if (!fs.existsSync(config.projectsConfigPath)) {
    checks.push({
      name: "projects_registry",
      status: "fail",
      detail: `Missing ${config.projectsConfigPath} (copy from projects.example.json)`,
    });
  } else {
    try {
      const reg = loadProjectsRegistry(config.projectsConfigPath, {
        checkLocalPaths: true,
      });
      checks.push({
        name: "projects_registry",
        status: "pass",
        detail: `Loaded ${Object.keys(reg.projects).length} project(s): ${Object.keys(reg.projects).join(", ")}`,
      });
    } catch (err) {
      checks.push({
        name: "projects_registry",
        status: "fail",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 4. lark-cli binary & auth status
  const larkVer = await runCmd(config.larkBin, ["--version"]);
  checks.push({
    name: "lark_cli_bin",
    status: larkVer.ok ? "pass" : "fail",
    detail: larkVer.ok ? larkVer.stdout : `Cannot run ${config.larkBin}: ${larkVer.stderr}`,
  });

  if (larkVer.ok) {
    const authRes = await runCmd(config.larkBin, ["auth", "status", "--json"]);
    if (!authRes.ok) {
      checks.push({
        name: "lark_auth",
        status: "fail",
        detail: authRes.stderr || authRes.stdout,
      });
    } else {
      try {
        const parsed = JSON.parse(authRes.stdout) as {
          identities?: {
            bot?: { available?: boolean; status?: string };
            user?: { available?: boolean; status?: string };
          };
        };
        const botReady = Boolean(parsed.identities?.bot?.available);
        const userReady = Boolean(parsed.identities?.user?.available);
        checks.push({
          name: "lark_auth_bot",
          status: botReady ? "pass" : "fail",
          detail: botReady ? "bot identity ready" : "bot identity not ready",
        });
        checks.push({
          name: "lark_auth_user",
          status: userReady ? "pass" : "warn",
          detail: userReady
            ? "user identity ready (Doc/Minutes expansion enabled)"
            : "user identity unavailable (Doc/Minutes links will gracefully degrade)",
        });
      } catch {
        checks.push({
          name: "lark_auth",
          status: "warn",
          detail: "Could not parse lark-cli auth status JSON",
        });
      }
    }
  }

  // 5. agy CLI availability & print/stream-json flags (Go flag writes --help to stderr)
  const agyHelp = await runCmd(config.agyBin, ["--help"]);
  const agyHelpText = `${agyHelp.stdout}\n${agyHelp.stderr}`;
  const hasRequiredFlags =
    agyHelpText.includes("--output-format") &&
    agyHelpText.includes("--conversation");
  checks.push({
    name: "agy_cli_bin",
    status: hasRequiredFlags ? "pass" : "fail",
    detail: hasRequiredFlags
      ? `${config.agyBin} available (supports --output-format, --conversation, --remote-agent=${agyHelpText.includes("--remote-agent")})`
      : `Cannot verify ${config.agyBin} CLI flags: ${agyHelpText.trim() || "missing expected flags"}`,
  });

  const ok = checks.every((c) => c.status !== "fail");
  return { ok, checks };
}

const isCliEntry =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isCliEntry) {
  runPreflight()
    .then(({ ok, checks }) => {
      for (const c of checks) {
        const icon = c.status === "pass" ? "✅" : c.status === "warn" ? "⚠️" : "❌";
        console.log(`${icon} [${c.name}] ${c.detail}`);
      }
      process.exit(ok ? 0 : 1);
    })
    .catch((err) => {
      console.error("Preflight failed:", err);
      process.exit(1);
    });
}
