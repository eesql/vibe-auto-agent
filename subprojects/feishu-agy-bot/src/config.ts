import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const ExecutionTargetSchema = z.enum(["local", "remote"]);

const RawProjectEntrySchema = z.object({
  name: z.string().min(1),
  executionTarget: ExecutionTargetSchema.default("local"),
  repoDir: z.string().min(1).optional(),
  baseBranch: z.string().min(1).default("main"),
  specOutputDir: z.string().min(1).default("docs/superpowers/specs"),
  planOutputDir: z.string().min(1).default("docs/superpowers/plans"),
  verifyCommands: z.array(z.string().min(1)).default([]),
  uiVerifyCommand: z.string().min(1).optional(),
  uiScreenshotsDir: z.string().min(1).optional(),
  releaseCommand: z.string().min(1).optional(),
  remoteProjectId: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
});

const RawProjectsFileSchema = z.object({
  defaultProject: z.string().min(1).optional(),
  chatBindings: z.record(z.string().min(1), z.string().min(1)).default({}),
  projects: z.record(z.string().min(1), RawProjectEntrySchema),
});

export type ExecutionTarget = z.infer<typeof ExecutionTargetSchema>;

export interface ProjectConfig {
  slug: string;
  name: string;
  executionTarget: ExecutionTarget;
  repoDir?: string;
  baseBranch?: string;
  specOutputDir: string;
  planOutputDir?: string;
  verifyCommands?: string[];
  uiVerifyCommand?: string;
  uiScreenshotsDir?: string;
  releaseCommand?: string;
  remoteProjectId?: string;
  model?: string;
}

export interface ProjectsRegistry {
  defaultProject?: string;
  chatBindings: Record<string, string>;
  projects: Record<string, ProjectConfig>;
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (!raw) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return fallback;
}

export interface BotConfig {
  sqlitePath: string;
  runsDir: string;
  projectsConfigPath: string;
  allowedChatIds: string[];
  allowedUserIds: string[];
  groupRequireUserAllowlist: boolean;
  botOpenId?: string;
  agyBin: string;
  larkBin: string;
  agyModel?: string;
  agyTurnTimeoutSec: number;
  agyDevTimeoutSec: number;
  agyIdleTimeoutSec: number;
  maxConcurrentAgyTurns: number;
  maxAutoFixRetries: number;
  progressEditIntervalMs: number;
}

export function loadBotConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  return {
    sqlitePath: env.FEISHU_AGY_SQLITE_PATH || ".bot-state/bot.sqlite",
    runsDir: env.FEISHU_AGY_RUNS_DIR || ".bot-runs",
    projectsConfigPath: env.PROJECTS_CONFIG_PATH || "projects.json",
    allowedChatIds: parseCsvList(env.ALLOWED_CHAT_IDS),
    allowedUserIds: parseCsvList(env.ALLOWED_USER_IDS),
    groupRequireUserAllowlist: parseBool(env.GROUP_REQUIRE_USER_ALLOWLIST, false),
    botOpenId: env.BOT_OPEN_ID?.trim() || undefined,
    agyBin: env.AGY_BIN?.trim() || "agy",
    larkBin: env.LARK_BIN?.trim() || "lark-cli",
    agyModel: env.AGY_MODEL?.trim() || undefined,
    agyTurnTimeoutSec: parsePositiveInt(env.AGY_TURN_TIMEOUT_SEC, 600),
    agyDevTimeoutSec: parsePositiveInt(env.AGY_DEV_TIMEOUT_SEC, 3600),
    agyIdleTimeoutSec: parsePositiveInt(env.AGY_IDLE_TIMEOUT_SEC, 300),
    maxConcurrentAgyTurns: parsePositiveInt(env.MAX_CONCURRENT_AGY_TURNS, 2),
    maxAutoFixRetries: parsePositiveInt(env.MAX_AUTO_FIX_RETRIES, 2),
    progressEditIntervalMs: parsePositiveInt(env.PROGRESS_EDIT_INTERVAL_MS, 3000),
  };
}

/**
 * Enforces fail-closed startup: at least one of ALLOWED_USER_IDS or ALLOWED_CHAT_IDS must be configured.
 */
export function assertAllowlistConfigured(config: BotConfig): void {
  if (config.allowedUserIds.length === 0 && config.allowedChatIds.length === 0) {
    throw new Error(
      "Refusing to start bot with empty allowlist: set ALLOWED_USER_IDS and/or ALLOWED_CHAT_IDS",
    );
  }
}

export function loadProjectsRegistry(
  filePath: string,
  opts: { checkLocalPaths?: boolean } = {},
): ProjectsRegistry {
  const resolvedPath = path.resolve(filePath);
  const rawJson = JSON.parse(fs.readFileSync(resolvedPath, "utf8")) as unknown;
  const parsed = RawProjectsFileSchema.parse(rawJson);

  const projects: Record<string, ProjectConfig> = {};
  for (const [slug, entry] of Object.entries(parsed.projects)) {
    if (entry.executionTarget === "local") {
      if (!entry.repoDir) {
        throw new Error(
          `Project "${slug}" has executionTarget="local" but is missing repoDir`,
        );
      }
      if (opts.checkLocalPaths && !fs.existsSync(entry.repoDir)) {
        throw new Error(
          `Project "${slug}" repoDir does not exist: ${entry.repoDir}`,
        );
      }
    }
    projects[slug] = {
      slug,
      name: entry.name,
      executionTarget: entry.executionTarget,
      repoDir: entry.repoDir,
      baseBranch: entry.baseBranch,
      specOutputDir: entry.specOutputDir,
      planOutputDir: entry.planOutputDir,
      verifyCommands: entry.verifyCommands,
      remoteProjectId: entry.remoteProjectId,
      model: entry.model,
    };
  }

  if (parsed.defaultProject && !projects[parsed.defaultProject]) {
    throw new Error(
      `defaultProject "${parsed.defaultProject}" is not defined in projects`,
    );
  }

  for (const [chatId, slug] of Object.entries(parsed.chatBindings)) {
    if (!projects[slug]) {
      throw new Error(
        `chatBindings["${chatId}"] references unknown project "${slug}"`,
      );
    }
  }

  return {
    defaultProject: parsed.defaultProject,
    chatBindings: parsed.chatBindings,
    projects,
  };
}
