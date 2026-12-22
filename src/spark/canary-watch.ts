import { redactSecrets } from "../security/secret-redactor.js";
import type { RunCliFn } from "./access-auditor.js";

export const CANARY_WINDOWS_MINUTES = [5, 15, 30] as const;
export type CanaryWindowMinutes = (typeof CANARY_WINDOWS_MINUTES)[number];

export const DEFAULT_MAX_ERROR_LOGS = 5;
export const DEFAULT_MAX_ERROR_RATE = 0.05;

export interface CanaryCheckRequest {
  appId: string;
  releaseId: string;
  windowMinutes: CanaryWindowMinutes;
  maxErrorLogs?: number;
  maxErrorRate?: number;
}

export interface CanaryDeps {
  runCli: RunCliFn;
  nowMs?: () => number;
}

export interface CanaryReport {
  appId: string;
  releaseId: string;
  windowMinutes: CanaryWindowMinutes;
  checkedAtMs: number;
  status: "healthy" | "alert";
  errorLogCount: number;
  errorRate: number;
  breachedThresholds: string[];
  sampleErrorMessages: string[];
}

function unwrapData(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
    return obj.data as Record<string, unknown>;
  }
  return obj;
}

function extractErrorRate(metricsPayload: unknown): number {
  const data = unwrapData(metricsPayload);
  const direct = data.error_rate ?? data.errorRate;
  if (typeof direct === "number" && Number.isFinite(direct)) {
    return direct;
  }
  return 0;
}

function extractErrorLogs(logsPayload: unknown): string[] {
  const data = unwrapData(logsPayload);
  const rawLogs = Array.isArray(data.logs)
    ? data.logs
    : Array.isArray(data.items)
      ? data.items
      : [];
  const messages: string[] = [];
  for (const item of rawLogs) {
    if (typeof item === "string") {
      messages.push(redactSecrets(item));
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const msg =
        typeof obj.message === "string"
          ? obj.message
          : typeof obj.msg === "string"
            ? obj.msg
            : JSON.stringify(obj);
      messages.push(redactSecrets(msg));
    }
  }
  return messages;
}

/**
 * Performs a strictly read-only post-release Canary check using
 * `apps +metric-list` and `apps +log-list --level error`.
 * Never clears caches, writes databases, or triggers automatic rollback.
 */
export async function runCanaryCheck(
  req: CanaryCheckRequest,
  deps: CanaryDeps,
): Promise<CanaryReport> {
  const maxErrorLogs = req.maxErrorLogs ?? DEFAULT_MAX_ERROR_LOGS;
  const maxErrorRate = req.maxErrorRate ?? DEFAULT_MAX_ERROR_RATE;
  const checkedAtMs = deps.nowMs ? deps.nowMs() : Date.now();

  const metricsRaw = await deps.runCli([
    "apps",
    "+metric-list",
    "--app-id",
    req.appId,
    "--environment",
    "online",
  ]);
  const logsRaw = await deps.runCli([
    "apps",
    "+log-list",
    "--app-id",
    req.appId,
    "--environment",
    "online",
    "--level",
    "error",
  ]);

  const errorRate = extractErrorRate(metricsRaw);
  const errorMessages = extractErrorLogs(logsRaw);
  const errorLogCount = errorMessages.length;

  const breachedThresholds: string[] = [];
  if (errorLogCount >= maxErrorLogs) {
    breachedThresholds.push(
      `error_logs=${errorLogCount} >= threshold=${maxErrorLogs}`,
    );
  }
  if (errorRate >= maxErrorRate) {
    breachedThresholds.push(
      `error_rate=${errorRate} >= threshold=${maxErrorRate}`,
    );
  }

  return {
    appId: req.appId,
    releaseId: req.releaseId,
    windowMinutes: req.windowMinutes,
    checkedAtMs,
    status: breachedThresholds.length > 0 ? "alert" : "healthy",
    errorLogCount,
    errorRate,
    breachedThresholds,
    sampleErrorMessages: errorMessages.slice(0, 3),
  };
}
