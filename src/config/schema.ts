import { z } from "zod";

const HarnessNameSchema = z.enum(["antigravity", "codex"]);
const ReviewModeSchema = z.enum(["cross_harness", "isolated_subagent"]);

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export const AppConfigSchema = z.object({
  ericOpenId: z.string().min(1, "ERIC_OPEN_ID is required"),
  sqlitePath: z.string().min(1).default(".vibe-state/ledger.sqlite"),
  runsDir: z.string().min(1).default(".vibe-runs"),
  baseAppToken: z.string().min(1).optional(),
  baseTableId: z.string().min(1).optional(),
  defaultCodingHarness: HarnessNameSchema.default("antigravity"),
  defaultReviewHarness: HarnessNameSchema.default("codex"),
  reviewMode: ReviewModeSchema.default("cross_harness"),
  allowedChatIds: z.array(z.string().min(1)).default([]),
  allowedUserIds: z.array(z.string().min(1)).default([]),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;
export type ReviewMode = z.infer<typeof ReviewModeSchema>;

/**
 * Loads and validates runtime configuration from environment variables.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return AppConfigSchema.parse({
    ericOpenId: env.ERIC_OPEN_ID,
    sqlitePath: env.VIBE_SQLITE_PATH || undefined,
    runsDir: env.VIBE_RUNS_DIR || undefined,
    baseAppToken: env.FEISHU_BASE_APP_TOKEN || undefined,
    baseTableId: env.FEISHU_BASE_TABLE_ID || undefined,
    defaultCodingHarness: env.DEFAULT_CODING_HARNESS || undefined,
    defaultReviewHarness: env.DEFAULT_REVIEW_HARNESS || undefined,
    reviewMode: env.REVIEW_MODE || undefined,
    allowedChatIds: parseCsvList(env.ALLOWED_CHAT_IDS),
    allowedUserIds: parseCsvList(env.ALLOWED_USER_IDS),
  });
}
