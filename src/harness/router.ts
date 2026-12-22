import type { AppConfig, ReviewMode } from "../config/schema.js";
import type {
  HarnessAdapter,
  HarnessId,
  PhaseRequest,
  PhaseResult,
  ReviewReport,
} from "./types.js";

export interface HarnessSelection {
  adapter: HarnessAdapter;
  enforcedProfile: PhaseRequest["allowedToolsProfile"];
  freshContext: boolean;
}

export interface SelectHarnessOptions {
  reviewMode?: ReviewMode;
}

/**
 * Resolves the configured default coding harness ID from AppConfig.
 */
export function resolveCodingHarnessId(config: AppConfig): HarnessId {
  return config.defaultCodingHarness;
}

/**
 * Selects the HarnessAdapter, tool profile, and context isolation policy for a phase.
 * Supports Q3 Option A cross-harness adversarial review (default, no same-harness fallback)
 * and V1 configurable `isolated_subagent` review (requires `supportsSubagents: true`).
 */
export function selectHarnessForPhase(
  phase: PhaseRequest["phase"],
  codingHarnessId: HarnessId,
  registry: Map<string, HarnessAdapter>,
  opts: SelectHarnessOptions = {},
): HarnessSelection {
  if (phase === "review") {
    const reviewMode = opts.reviewMode ?? "cross_harness";
    if (reviewMode === "isolated_subagent") {
      const codingAdapter = registry.get(codingHarnessId);
      if (!codingAdapter) {
        throw new Error(`Coding harness adapter "${codingHarnessId}" is not registered`);
      }
      if (!codingAdapter.capabilities.supportsSubagents) {
        throw new Error(
          `isolated_subagent review mode requires a harness with subagent support; "${codingHarnessId}" does not support subagents`,
        );
      }
      return {
        adapter: codingAdapter,
        enforcedProfile: "read_only",
        freshContext: true,
      };
    }

    const reviewHarnessId: HarnessId =
      codingHarnessId === "antigravity" ? "codex" : "antigravity";
    const reviewAdapter = registry.get(reviewHarnessId);
    if (!reviewAdapter) {
      throw new Error(
        `Cross-harness review adapter "${reviewHarnessId}" is not registered; same-harness fallback is forbidden`,
      );
    }
    return {
      adapter: reviewAdapter,
      enforcedProfile: "read_only",
      freshContext: true,
    };
  }

  const codingAdapter = registry.get(codingHarnessId);
  if (!codingAdapter) {
    throw new Error(`Coding harness adapter "${codingHarnessId}" is not registered`);
  }

  return {
    adapter: codingAdapter,
    enforcedProfile: "local_dev_no_prod_cli",
    freshContext: false,
  };
}

/**
 * Validates that a review PhaseResult contains a structured ReviewReport.
 */
export function assertStructuredReviewReport(result: PhaseResult): ReviewReport {
  if (!result.reviewReport) {
    throw new Error(
      `Review phase (session ${result.sessionId}) did not return a structured ReviewReport`,
    );
  }
  return result.reviewReport;
}
