import { execFile } from "node:child_process";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ExecFn = (
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
) => Promise<ExecResult>;

export interface RunLarkCliOptions {
  identity: "user" | "bot";
  cwd?: string;
  execFn?: ExecFn;
}

/**
 * Raised when lark-cli exits with code 10 (interactive confirmation required).
 * Callers must never auto-retry with --yes or execute any CLI hint.
 */
export class ConfirmationRequiredError extends Error {
  readonly command: string;
  readonly impactSummary: string;

  constructor(command: string, impactSummary: string) {
    super(`Confirmation required for "${command}": ${impactSummary}`);
    this.name = "ConfirmationRequiredError";
    this.command = command;
    this.impactSummary = impactSummary;
  }
}

/**
 * Raised when lark-cli fails, returns non-zero exit code, malformed JSON,
 * or an envelope with ok !== true / missing data.
 */
export class LarkCliError extends Error {
  readonly exitCode: number;
  readonly code?: string;
  readonly rawMessage: string;

  constructor(exitCode: number, rawMessage: string, code?: string) {
    super(code ? `lark-cli error (${code}, exit ${exitCode}): ${rawMessage}` : `lark-cli error (exit ${exitCode}): ${rawMessage}`);
    this.name = "LarkCliError";
    this.exitCode = exitCode;
    this.code = code;
    this.rawMessage = rawMessage;
  }
}

const defaultExecFn: ExecFn = (cmd, args, env, cwd) =>
  new Promise((resolve, reject) => {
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

function tryParseJson(raw: string): unknown | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function extractErrorDetails(
  parsed: unknown,
  stderr: string,
  fallback: string,
): { code?: string; message: string } {
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const errObj =
      obj.error && typeof obj.error === "object"
        ? (obj.error as Record<string, unknown>)
        : obj;
    // Intentionally ignore `hint` so it is never propagated or dispatched.
    const code =
      typeof errObj.type === "string"
        ? errObj.type
        : typeof errObj.code === "string"
          ? errObj.code
          : undefined;
    const message =
      typeof errObj.message === "string" && errObj.message.trim().length > 0
        ? errObj.message
        : stderr.trim() || fallback;
    return { code, message };
  }
  return { message: stderr.trim() || fallback };
}

function buildCliArgs(args: string[], identity: "user" | "bot"): string[] {
  const finalArgs = [...args];
  const isAuth = finalArgs[0] === "auth";
  const authSub = isAuth ? finalArgs[1] : undefined;

  if (isAuth) {
    // auth status rejects --as; auth qrcode rejects --json.
    if (authSub !== "qrcode" && !finalArgs.includes("--json")) {
      finalArgs.push("--json");
    }
    return finalArgs;
  }

  if (!finalArgs.includes("--as")) {
    finalArgs.push("--as", identity);
  }
  if (!finalArgs.includes("--json")) {
    finalArgs.push("--json");
  }
  return finalArgs;
}

/**
 * Executes lark-cli safely via execFile (no shell interpolation),
 * suppressing update/skills notifiers and enforcing v1.0.100 envelope rules.
 */
export async function runLarkCli<T = unknown>(
  args: string[],
  opts: RunLarkCliOptions,
): Promise<T> {
  const execFn = opts.execFn ?? defaultExecFn;
  const finalArgs = buildCliArgs(args, opts.identity);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
  };

  const result = await execFn("lark-cli", finalArgs, env, opts.cwd);

  if (result.exitCode === 10) {
    const parsed = tryParseJson(result.stdout);
    const { message } = extractErrorDetails(
      parsed,
      result.stderr,
      "Confirmation required",
    );
    throw new ConfirmationRequiredError(args.join(" "), message);
  }

  if (result.exitCode !== 0) {
    const parsed = tryParseJson(result.stdout);
    const { code, message } = extractErrorDetails(
      parsed,
      result.stderr,
      `Command exited with code ${result.exitCode}`,
    );
    throw new LarkCliError(result.exitCode, message, code);
  }

  const isAuth = args[0] === "auth";
  const authSub = isAuth ? args[1] : undefined;

  if (isAuth && authSub === "qrcode") {
    return result.stdout as unknown as T;
  }

  const parsed = tryParseJson(result.stdout);
  if (parsed === undefined) {
    throw new LarkCliError(
      0,
      "Malformed JSON output from lark-cli",
      "invalid_json",
    );
  }

  if (isAuth) {
    return parsed as T;
  }

  if (!parsed || typeof parsed !== "object") {
    throw new LarkCliError(0, "Invalid envelope from lark-cli", "invalid_envelope");
  }

  const envelope = parsed as Record<string, unknown>;
  if (envelope.ok !== true) {
    const { code, message } = extractErrorDetails(
      envelope,
      result.stderr,
      "lark-cli envelope ok !== true",
    );
    throw new LarkCliError(0, message, code);
  }

  if (!("data" in envelope) || envelope.data === undefined) {
    throw new LarkCliError(
      0,
      "Missing data field in lark-cli envelope",
      "missing_data",
    );
  }

  return envelope.data as T;
}
