import { execFile } from "node:child_process";
import type { ExecFn, ExecResult } from "../lark/cli-runner.js";

export interface OfflineGateStepResult {
  name: string;
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  passed: boolean;
}

export interface OfflineGateResult {
  passed: boolean;
  steps: OfflineGateStepResult[];
  failedStep?: string;
}

export interface RunOfflineGateOptions {
  packageJsonChanged?: boolean;
  execFn?: ExecFn;
  env?: NodeJS.ProcessEnv;
}

const defaultExecFn: ExecFn = (cmd, args, env, cwd) =>
  new Promise<ExecResult>((resolve, reject) => {
    execFile(cmd, args, { env, cwd, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) {
        resolve({ exitCode: 0, stdout, stderr });
        return;
      }
      const errWithCode = err as NodeJS.ErrnoException & { code?: number | string };
      if (typeof errWithCode.code === "number") {
        resolve({ exitCode: errWithCode.code, stdout, stderr });
        return;
      }
      reject(err);
    });
  });

/**
 * Runs the 3-in-1 offline verification gate sequentially:
 * 1. npm run lint
 * 2. npm run build:prod
 * 3. npm test
 * 4. ./scripts/gen-linux-lock.sh (only when packageJsonChanged is true)
 */
export async function runOfflineGate(
  workspaceDir: string,
  opts: RunOfflineGateOptions = {},
): Promise<OfflineGateResult> {
  const execFn = opts.execFn ?? defaultExecFn;
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env };

  const plannedSteps: Array<{ name: string; cmd: string; args: string[] }> = [
    { name: "lint", cmd: "npm", args: ["run", "lint"] },
    { name: "build:prod", cmd: "npm", args: ["run", "build:prod"] },
    { name: "test", cmd: "npm", args: ["test"] },
  ];

  if (opts.packageJsonChanged) {
    plannedSteps.push({
      name: "linux-x64-lock",
      cmd: "bash",
      args: ["./scripts/gen-linux-lock.sh"],
    });
  }

  const steps: OfflineGateStepResult[] = [];
  for (const step of plannedSteps) {
    const result = await execFn(step.cmd, step.args, env, workspaceDir);
    const passed = result.exitCode === 0;
    steps.push({
      name: step.name,
      command: `${step.cmd} ${step.args.join(" ")}`.trim(),
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      passed,
    });
    if (!passed) {
      return {
        passed: false,
        steps,
        failedStep: step.name,
      };
    }
  }

  return {
    passed: true,
    steps,
  };
}
