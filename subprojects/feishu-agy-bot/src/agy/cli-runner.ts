import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import type { ProjectConfig } from "../config.js";
import { redactSecrets } from "../intake/normalizer.js";

export interface AgySpawnProcess {
  stdout: Readable;
  stderr: Readable;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "close", listener: (code: number | null) => void): this;
  kill(signal?: NodeJS.Signals | number): boolean;
  pid?: number;
}

export type AgySpawnFn = (
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
) => AgySpawnProcess;

export type GitStatusFn = (cwd: string) => Promise<string[]>;

export interface AgyTurnRequest {
  project: ProjectConfig;
  prompt: string;
  conversationId?: string;
  executionMode?: "plan" | "auto";
  attachmentDir?: string;
  workingDir: string;
  timeoutSec: number;
  idleTimeoutSec?: number;
  model?: string;
  onConversationId?: (id: string) => void;
  onProgress?: (label: string) => void;
}

export interface AgyTurnResult {
  ok: boolean;
  conversationId?: string;
  response: string;
  usage?: Record<string, unknown>;
  durationMs: number;
  unexpectedDirtyFiles: string[];
  error?: string;
}

const SAFE_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "GEMINI_API_KEY",
] as const;

export function buildSanitizedAgyEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENV_ALLOWLIST) {
    const val = baseEnv[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return env;
}

const READONLY_HEADLESS_SETTINGS = JSON.stringify({
  permissions: {
    allow: ["command(*)"],
    deny: ["write_file", "edit_file"],
  },
});

export function buildAgyArgs(req: AgyTurnRequest): string[] {
  const mode = req.executionMode ?? "plan";
  const args = [
    "-p",
    req.prompt,
    "--mode",
    "auto",
    "--sandbox",
    "--output-format",
    "stream-json",
  ];

  if (mode === "plan") {
    args.push("--settings", READONLY_HEADLESS_SETTINGS);
  } else {
    args.push("--dangerously-skip-permissions");
  }

  if (req.conversationId) {
    args.push("--conversation", req.conversationId);
  }

  if (req.project.executionTarget === "remote") {
    args.push("--remote-agent");
    if (req.project.remoteProjectId) {
      args.push("--project", req.project.remoteProjectId);
    }
  } else if (req.attachmentDir) {
    args.push("--add-dir", req.attachmentDir);
  }

  const effectiveModel = req.model ?? req.project.model;
  if (effectiveModel) {
    args.push("--model", effectiveModel);
  }

  return args;
}

const defaultSpawnFn: AgySpawnFn = (cmd, args, opts) =>
  spawn(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["ignore", "pipe", "pipe"],
  }) as unknown as AgySpawnProcess;

const defaultGitStatusFn: GitStatusFn = (cwd) =>
  new Promise((resolve) => {
    if (!fs.existsSync(path.join(cwd, ".git"))) {
      resolve([]);
      return;
    }
    execFile("git", ["status", "--porcelain"], { cwd }, (err, stdout) => {
      if (err) {
        resolve([]);
        return;
      }
      const lines = String(stdout ?? "")
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0);
      resolve(lines);
    });
  });

export class AgyCliRunner {
  private readonly agyBin: string;
  private readonly spawnFn: AgySpawnFn;
  private readonly gitStatusFn: GitStatusFn;
  private readonly baseEnv?: NodeJS.ProcessEnv;

  constructor(
    opts: {
      agyBin?: string;
      spawnFn?: AgySpawnFn;
      gitStatusFn?: GitStatusFn;
      baseEnv?: NodeJS.ProcessEnv;
    } = {},
  ) {
    this.agyBin = opts.agyBin ?? "agy";
    this.spawnFn = opts.spawnFn ?? defaultSpawnFn;
    this.gitStatusFn = opts.gitStatusFn ?? defaultGitStatusFn;
    this.baseEnv = opts.baseEnv;
  }

  async runTurn(req: AgyTurnRequest): Promise<AgyTurnResult> {
    const startedAt = Date.now();
    const isLocalReadOnly =
      req.project.executionTarget === "local" && (req.executionMode ?? "plan") === "plan";
    const beforeDirty = isLocalReadOnly ? await this.gitStatusFn(req.workingDir) : [];
    const beforeSet = new Set(beforeDirty);

    const args = buildAgyArgs(req);
    const env = buildSanitizedAgyEnv(this.baseEnv);

    return new Promise<AgyTurnResult>((resolve) => {
      let proc: AgySpawnProcess;
      try {
        proc = this.spawnFn(this.agyBin, args, { cwd: req.workingDir, env });
      } catch (err) {
        resolve({
          ok: false,
          conversationId: req.conversationId,
          response: "",
          durationMs: Date.now() - startedAt,
          unexpectedDirtyFiles: [],
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      let stdoutBuf = "";
      let stderrBuf = "";
      let conversationId = req.conversationId;
      let accumulatedText = "";
      let finalResponse: string | undefined;
      let finalStatus: string | undefined;
      let finalError: string | undefined;
      let deniedActions: string[] = [];
      let usage: Record<string, unknown> | undefined;
      let timedOut = false;
      let timedOutReason: "wall" | "idle" | undefined;
      let settled = false;

      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const triggerTimeout = (reason: "wall" | "idle") => {
        if (settled || timedOut) return;
        timedOut = true;
        timedOutReason = reason;
        proc.kill("SIGTERM");
        killTimer = setTimeout(() => {
          proc.kill("SIGKILL");
        }, 2000);
      };

      const timeoutTimer =
        req.timeoutSec > 0
          ? setTimeout(() => triggerTimeout("wall"), req.timeoutSec * 1000)
          : undefined;

      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const resetIdleTimer = () => {
        if (!req.idleTimeoutSec || req.idleTimeoutSec <= 0 || settled) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => triggerTimeout("idle"), req.idleTimeoutSec * 1000);
      };
      resetIdleTimer();

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        let parsed: Record<string, unknown>;
        try {
          const val = JSON.parse(trimmed) as unknown;
          if (!val || typeof val !== "object" || Array.isArray(val)) return;
          parsed = val as Record<string, unknown>;
        } catch {
          return;
        }

        const evtType = typeof parsed.event === "string" ? parsed.event : "";
        const nestedStep =
          parsed.step_update && typeof parsed.step_update === "object"
            ? (parsed.step_update as Record<string, unknown>)
            : parsed;
        const nestedResult =
          parsed.result && typeof parsed.result === "object"
            ? (parsed.result as Record<string, unknown>)
            : parsed;

        const candidateConvId =
          (typeof parsed.conversation_id === "string" && parsed.conversation_id) ||
          (typeof nestedStep.conversation_id === "string" && nestedStep.conversation_id) ||
          (typeof nestedResult.conversation_id === "string" && nestedResult.conversation_id) ||
          "";
        if (candidateConvId.length > 0 && candidateConvId !== conversationId) {
          conversationId = candidateConvId;
          req.onConversationId?.(conversationId);
        }

        if (evtType === "step_update") {
          const toolCall =
            nestedStep.tool_call && typeof nestedStep.tool_call === "object"
              ? (nestedStep.tool_call as Record<string, unknown>)
              : undefined;
          const toolInfo =
            nestedStep.tool_info && typeof nestedStep.tool_info === "object"
              ? (nestedStep.tool_info as Record<string, unknown>)
              : undefined;
          const resolvedToolName =
            (typeof nestedStep.tool_name === "string" && nestedStep.tool_name) ||
            (typeof toolInfo?.name === "string" && toolInfo.name) ||
            (typeof toolCall?.name === "string" && toolCall.name) ||
            "";
          if (resolvedToolName.length > 0) {
            req.onProgress?.(resolvedToolName);
          } else if (
            typeof nestedStep.step_type === "string" &&
            nestedStep.step_type !== "user_input" &&
            nestedStep.step_type !== "system_message" &&
            nestedStep.step_type !== "agent_response"
          ) {
            req.onProgress?.(nestedStep.step_type);
          }
          if (typeof nestedStep.text_delta === "string") {
            accumulatedText += nestedStep.text_delta;
          }
        } else if (evtType === "result") {
          if (typeof nestedResult.status === "string") {
            finalStatus = nestedResult.status;
          }
          if (typeof nestedResult.response === "string") {
            finalResponse = nestedResult.response;
          }
          if (typeof nestedResult.error === "string") {
            finalError = nestedResult.error;
          }
          if (Array.isArray(nestedResult.denied_actions)) {
            deniedActions = nestedResult.denied_actions
              .map((item) => {
                if (item && typeof item === "object") {
                  const rec = item as Record<string, unknown>;
                  return String(rec.display_name ?? rec.action ?? "unknown");
                }
                return String(item);
              })
              .filter(Boolean);
          }
          if (nestedResult.usage && typeof nestedResult.usage === "object") {
            usage = nestedResult.usage as Record<string, unknown>;
          }
        }
      };

      proc.stdout.on("data", (chunk: Buffer | string) => {
        resetIdleTimer();
        stdoutBuf += chunk.toString();
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) {
          handleLine(line);
        }
      });

      proc.stderr.on("data", (chunk: Buffer | string) => {
        resetIdleTimer();
        stderrBuf += chunk.toString();
      });

      const finish = async (exitCode: number | null, spawnErr?: Error) => {
        if (settled) return;
        settled = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (idleTimer) clearTimeout(idleTimer);
        if (killTimer) clearTimeout(killTimer);

        if (stdoutBuf.trim()) {
          handleLine(stdoutBuf);
        }

        const afterDirty = isLocalReadOnly ? await this.gitStatusFn(req.workingDir) : [];
        const unexpectedDirtyFiles = afterDirty.filter((f) => !beforeSet.has(f));

        const response = redactSecrets(finalResponse ?? accumulatedText).trim();
        const statusOk =
          !spawnErr &&
          !timedOut &&
          exitCode === 0 &&
          (finalStatus === undefined || finalStatus === "SUCCESS") &&
          response.length > 0;

        let error: string | undefined;
        if (spawnErr) {
          error = spawnErr.message;
        } else if (timedOut) {
          error =
            timedOutReason === "idle"
              ? `agy turn stalled with no activity for ${req.idleTimeoutSec}s`
              : `agy turn timed out after ${req.timeoutSec}s`;
        } else if (!statusOk) {
          const deniedMsg =
            deniedActions.length > 0
              ? `agy aborted due to denied headless tool permissions: ${deniedActions.join(", ")}`
              : undefined;
          error = redactSecrets(
            finalError ||
              deniedMsg ||
              stderrBuf.trim() ||
              (response.length === 0
                ? "agy returned an empty response"
                : `agy exited with code ${String(exitCode)}`),
          );
        }

        resolve({
          ok: statusOk,
          conversationId,
          response,
          usage,
          durationMs: Date.now() - startedAt,
          unexpectedDirtyFiles,
          error,
        });
      };

      proc.on("error", (err) => {
        void finish(1, err);
      });

      proc.on("close", (code) => {
        void finish(code);
      });
    });
  }
}
