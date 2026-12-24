import type { ExecutionTarget } from "../config.js";

export interface SpecHandoffRecord {
  sessionId: string;
  projectSlug: string;
  executionTarget: ExecutionTarget;
  repoDir?: string;
  agyConversationId?: string;
  specPath: string;
  archiveSpecPath: string;
  specSha256: string;
  confirmedByOpenId: string;
  confirmedAtMs: number;
}

export interface PlanHandoffRecord {
  sessionId: string;
  projectSlug: string;
  executionTarget: ExecutionTarget;
  repoDir?: string;
  agyConversationId?: string;
  specPath?: string;
  planPath: string;
  archivePlanPath: string;
  planSha256: string;
  confirmedByOpenId: string;
  confirmedAtMs: number;
}

/**
 * Extension seam for Phase 2 automated coding, testing, and PR creation
 * once a Feishu Spec / Plan has been confirmed and locked.
 */
export interface Phase2ExecutorPort {
  onSpecConfirmed(record: SpecHandoffRecord): Promise<void>;
  onPlanConfirmed?(record: PlanHandoffRecord): Promise<void>;
}

export class NoopPhase2Executor implements Phase2ExecutorPort {
  async onSpecConfirmed(record: SpecHandoffRecord): Promise<void> {
    console.log(
      `[feishu-agy-bot] Spec confirmed & locked (session=${record.sessionId}, project=${record.projectSlug}, path=${record.specPath}, conv=${record.agyConversationId ?? "none"})`,
    );
  }

  async onPlanConfirmed(record: PlanHandoffRecord): Promise<void> {
    console.log(
      `[feishu-agy-bot] Plan confirmed & locked (session=${record.sessionId}, project=${record.projectSlug}, path=${record.planPath}, conv=${record.agyConversationId ?? "none"})`,
    );
  }
}
