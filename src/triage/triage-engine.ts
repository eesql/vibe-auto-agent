import { scanFastPathRedlines, type RedlineId } from "./fast-path.js";

export type TriageLevel = "light" | "medium" | "heavy";

export interface CollectedBundle {
  taskId: string;
  rawMessage: string;
  wrappedPromptContext: string;
  artifactPaths: string[];
  sources?: Array<{ kind: string; id?: string; url?: string }>;
}

export interface SlowPathEvidence {
  estimatedFiles: number;
  hasDdl: boolean;
  coreModules: number;
  verifiableLocally: boolean;
  rationale: string;
}

export type SlowPathScorer = (bundle: CollectedBundle) => Promise<SlowPathEvidence>;

export interface TriageReport {
  taskId: string;
  level: TriageLevel;
  matchedRedlines: RedlineId[];
  reasons: string[];
  estimatedFiles: number;
  hasDdl: boolean;
  coreModules: number;
  verifiableLocally: boolean;
  rationale?: string;
  heavyAssessmentMarkdown?: string;
  bypassedSlowPath: boolean;
}

export interface ActualScope {
  changedFiles: number;
  hasDdl: boolean;
  coreModules: number;
  verifiableLocally: boolean;
  touchedText?: string;
}

export interface ScopeRecheckResult {
  ok: boolean;
  drifted: boolean;
  invalidateApprovals: boolean;
  newLevel: TriageLevel;
  matchedRedlines: RedlineId[];
  reasons: string[];
}

export class MissingTriageEvidenceError extends Error {
  readonly missingFields: string[];

  constructor(missingFields: string[], message?: string) {
    super(message ?? `Missing required triage evidence: ${missingFields.join(", ")}`);
    this.name = "MissingTriageEvidenceError";
    this.missingFields = missingFields;
  }
}

const MAX_LIGHT_FILES = 5;
const MAX_MEDIUM_FILES = 20;
const MIN_HEAVY_CORE_MODULES = 3;

function validateSlowPathEvidence(evidence: Partial<SlowPathEvidence> | undefined): SlowPathEvidence {
  const missing: string[] = [];
  if (!evidence || typeof evidence !== "object") {
    throw new MissingTriageEvidenceError([
      "estimatedFiles",
      "hasDdl",
      "coreModules",
      "verifiableLocally",
    ]);
  }
  if (typeof evidence.estimatedFiles !== "number" || !Number.isFinite(evidence.estimatedFiles) || evidence.estimatedFiles < 0) {
    missing.push("estimatedFiles");
  }
  if (typeof evidence.hasDdl !== "boolean") {
    missing.push("hasDdl");
  }
  if (typeof evidence.coreModules !== "number" || !Number.isFinite(evidence.coreModules) || evidence.coreModules < 0) {
    missing.push("coreModules");
  }
  if (typeof evidence.verifiableLocally !== "boolean") {
    missing.push("verifiableLocally");
  }
  if (missing.length > 0) {
    throw new MissingTriageEvidenceError(missing);
  }
  return {
    estimatedFiles: evidence.estimatedFiles as number,
    hasDdl: evidence.hasDdl as boolean,
    coreModules: evidence.coreModules as number,
    verifiableLocally: evidence.verifiableLocally as boolean,
    rationale: typeof evidence.rationale === "string" ? evidence.rationale : "",
  };
}

function evaluateR4Reasons(scope: {
  estimatedFiles: number;
  coreModules: number;
  verifiableLocally: boolean;
}): string[] {
  const reasons: string[] = [];
  if (!scope.verifiableLocally) {
    reasons.push("R4: Change is not verifiable locally");
  }
  if (scope.estimatedFiles > MAX_MEDIUM_FILES) {
    reasons.push(`R4: Estimated file count (${scope.estimatedFiles}) exceeds ${MAX_MEDIUM_FILES}`);
  }
  if (scope.coreModules >= MIN_HEAVY_CORE_MODULES) {
    reasons.push(`R4: Core module span (${scope.coreModules}) reaches >= ${MIN_HEAVY_CORE_MODULES}`);
  }
  return reasons;
}

function classifyNonRedlineLevel(estimatedFiles: number, hasDdl: boolean): "light" | "medium" {
  if (!hasDdl && estimatedFiles <= MAX_LIGHT_FILES) {
    return "light";
  }
  return "medium";
}

function buildHeavyAssessmentMarkdown(params: {
  taskId: string;
  matchedRedlines: RedlineId[];
  reasons: string[];
  estimatedFiles: number;
  hasDdl: boolean;
  coreModules: number;
}): string {
  const splitSuggestions: string[] = [];
  if (params.matchedRedlines.includes("R1")) {
    splitSuggestions.push("- **R1 (数据与跨应用)**: 改为只增可空列的渐进式 DDL，禁止在线删列/改类型；跨应用联动改为异步事件或人工核对。");
  }
  if (params.matchedRedlines.includes("R2")) {
    splitSuggestions.push("- **R2 (平台硬限制)**: 将定时任务调整为 `>= 30` 分钟，保持租户内可见范围，避免自定义容器/非标准协议。");
  }
  if (params.matchedRedlines.includes("R3")) {
    splitSuggestions.push("- **R3 (核心域边界)**: 将核心审批、RBAC、财务/薪酬核算逻辑拆出，由人工架构评审后分期实现。");
  }
  if (params.matchedRedlines.includes("R4")) {
    splitSuggestions.push("- **R4 (复杂度与可验证性)**: 按子模块拆分为 `<= 20` 文件且可本地 E2E 验证的独立任务。");
  }

  return [
    `# 重型需求评估单 (${params.taskId})`,
    "",
    "- **处置状态**: `ESCALATED_TO_HUMAN`（已熔断：零 Git 分支创建、零 DB 变更、零代码写入）",
    `- **命中红线**: ${params.matchedRedlines.join(", ")}`,
    `- **影响评估**: files=${params.estimatedFiles}, hasDdl=${params.hasDdl}, coreModules=${params.coreModules}`,
    "",
    "## 命中原因",
    ...params.reasons.map((r) => `- ${r}`),
    "",
    "## 拆分建议",
    ...splitSuggestions,
  ].join("\n");
}

/**
 * Runs two-stage triage (Fast Path R1-R3 circuit breaker -> Slow Path scoring + R4).
 * Never executes untrusted input or performs workspace/DB/Git side effects.
 */
export async function evaluateTriage(
  bundle: CollectedBundle,
  opts: { slowPathScorer?: SlowPathScorer } = {},
): Promise<TriageReport> {
  const combinedUntrustedText = `${bundle.rawMessage}\n${bundle.wrappedPromptContext}`;
  const fastScan = scanFastPathRedlines(combinedUntrustedText);

  if (fastScan.matchedRedlines.length > 0) {
    const hasDdl = fastScan.matchedRedlines.includes("R1");
    return {
      taskId: bundle.taskId,
      level: "heavy",
      matchedRedlines: fastScan.matchedRedlines,
      reasons: fastScan.reasons,
      estimatedFiles: 0,
      hasDdl,
      coreModules: 0,
      verifiableLocally: false,
      bypassedSlowPath: true,
      heavyAssessmentMarkdown: buildHeavyAssessmentMarkdown({
        taskId: bundle.taskId,
        matchedRedlines: fastScan.matchedRedlines,
        reasons: fastScan.reasons,
        estimatedFiles: 0,
        hasDdl,
        coreModules: 0,
      }),
    };
  }

  if (!opts.slowPathScorer) {
    throw new MissingTriageEvidenceError([
      "slowPathScorer",
      "estimatedFiles",
      "hasDdl",
      "coreModules",
      "verifiableLocally",
    ]);
  }

  const rawEvidence = await opts.slowPathScorer(bundle);
  const evidence = validateSlowPathEvidence(rawEvidence);
  const r4Reasons = evaluateR4Reasons(evidence);

  if (r4Reasons.length > 0) {
    const matchedRedlines: RedlineId[] = ["R4"];
    return {
      taskId: bundle.taskId,
      level: "heavy",
      matchedRedlines,
      reasons: r4Reasons,
      estimatedFiles: evidence.estimatedFiles,
      hasDdl: evidence.hasDdl,
      coreModules: evidence.coreModules,
      verifiableLocally: evidence.verifiableLocally,
      rationale: evidence.rationale,
      bypassedSlowPath: false,
      heavyAssessmentMarkdown: buildHeavyAssessmentMarkdown({
        taskId: bundle.taskId,
        matchedRedlines,
        reasons: r4Reasons,
        estimatedFiles: evidence.estimatedFiles,
        hasDdl: evidence.hasDdl,
        coreModules: evidence.coreModules,
      }),
    };
  }

  const level = classifyNonRedlineLevel(evidence.estimatedFiles, evidence.hasDdl);
  return {
    taskId: bundle.taskId,
    level,
    matchedRedlines: [],
    reasons: evidence.rationale ? [evidence.rationale] : [],
    estimatedFiles: evidence.estimatedFiles,
    hasDdl: evidence.hasDdl,
    coreModules: evidence.coreModules,
    verifiableLocally: evidence.verifiableLocally,
    rationale: evidence.rationale,
    bypassedSlowPath: false,
  };
}

const LEVEL_RANK: Record<TriageLevel, number> = {
  light: 1,
  medium: 2,
  heavy: 3,
};

/**
 * Rechecks actual scope before writes/branching. Stops on scope drift and invalidates prior approvals.
 */
export function recheckScopeBeforeWrite(
  triage: TriageReport,
  actual: ActualScope,
): ScopeRecheckResult {
  const fastScan = actual.touchedText ? scanFastPathRedlines(actual.touchedText) : { matchedRedlines: [], reasons: [] };
  const r4Reasons = evaluateR4Reasons({
    estimatedFiles: actual.changedFiles,
    coreModules: actual.coreModules,
    verifiableLocally: actual.verifiableLocally,
  });

  const matchedRedlines = Array.from(
    new Set<RedlineId>([
      ...fastScan.matchedRedlines,
      ...(r4Reasons.length > 0 ? (["R4"] as RedlineId[]) : []),
    ]),
  );
  const reasons = [...fastScan.reasons, ...r4Reasons];

  const newLevel: TriageLevel =
    matchedRedlines.length > 0
      ? "heavy"
      : classifyNonRedlineLevel(actual.changedFiles, actual.hasDdl);

  const ddlIntroduced = !triage.hasDdl && actual.hasDdl;
  const escalated = LEVEL_RANK[newLevel] > LEVEL_RANK[triage.level];
  const drifted = escalated || ddlIntroduced || matchedRedlines.length > 0;

  if (ddlIntroduced) {
    reasons.push("Scope drift: DDL introduced after triage");
  }
  if (escalated) {
    reasons.push(`Scope drift: level escalated from ${triage.level} to ${newLevel}`);
  }

  return {
    ok: !drifted,
    drifted,
    invalidateApprovals: drifted,
    newLevel,
    matchedRedlines,
    reasons,
  };
}
