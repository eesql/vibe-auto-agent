import {
  G4_TOKEN_TTL_MS,
  type ApprovalTokenRecord,
  type GateName,
  type LedgerStore,
  type TaskRecord,
  type WorkflowState,
} from "../ledger/state-machine.js";

export type CallbackGate = GateName | "ROLLBACK";
export type CallbackAction = "approve" | "reject";

export interface CardCallbackEvent {
  taskId: string;
  gate: CallbackGate;
  action: CallbackAction;
  actorOpenId: string;
  commitId?: string;
  intentHash?: string;
  messageId?: string;
  eventId?: string;
  cardIssuedAtMs?: number;
  nowMs?: number;
  signatureValid?: boolean;
  terminate?: boolean;
}

export interface CallbackRouterDeps {
  store: LedgerStore;
  ericOpenId: string;
  nowMs?: number;
  currentCommitId?: string;
  expectedIntentHash?: string;
}

export type CallbackDecisionCode =
  | "ACCEPTED"
  | "INVALID_SIGNATURE"
  | "MISSING_ACTOR"
  | "TASK_NOT_FOUND"
  | "REPLAYED_CALLBACK"
  | "INVALID_STATE"
  | "UNAUTHORIZED_ACTOR"
  | "STALE_G4_CARD"
  | "SHA_DRIFT"
  | "INTENT_DRIFT";

export interface CallbackDecision {
  accepted: boolean;
  code: CallbackDecisionCode;
  reason: string;
  task?: TaskRecord;
  approvalToken?: ApprovalTokenRecord;
}

const EXPECTED_STATES_BY_GATE: Record<CallbackGate, readonly WorkflowState[]> = {
  G1: ["WAIT_SPEC_CONFIRM"],
  G2: ["WAIT_PLAN_CONFIRM"],
  G3: ["WAIT_PREVIEW_ACCEPT"],
  G4: ["WAIT_RELEASE_APPROVAL"],
  ROLLBACK: ["POST_RELEASE_VERIFY", "CANARY_WATCH"],
};

const ERIC_ONLY_GATES = new Set<CallbackGate>(["G2", "G4", "ROLLBACK"]);

function rejectDecision(
  code: CallbackDecisionCode,
  reason: string,
  task?: TaskRecord,
): CallbackDecision {
  return { accepted: false, code, reason, task };
}

function getProcessedIds(task: TaskRecord): string[] {
  const raw = task.metadata.processedCallbackIds;
  return Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === "string")
    : [];
}

/**
 * Handles Feishu interactive card callbacks with Q4 Option A RBAC,
 * G4 30-min staleness, replay protection, and SHA/intent drift checks.
 */
export function handleCardCallback(
  evt: CardCallbackEvent,
  deps: CallbackRouterDeps,
): CallbackDecision {
  const nowMs = evt.nowMs ?? deps.nowMs ?? Date.now();

  if (evt.signatureValid === false) {
    return rejectDecision("INVALID_SIGNATURE", "Invalid Feishu callback signature");
  }

  if (!evt.actorOpenId || !evt.actorOpenId.trim()) {
    return rejectDecision("MISSING_ACTOR", "Missing actorOpenId in callback");
  }

  const task = deps.store.getTask(evt.taskId);
  if (!task) {
    return rejectDecision("TASK_NOT_FOUND", `Task not found: ${evt.taskId}`);
  }

  const processedIds = getProcessedIds(task);
  if (evt.eventId && processedIds.includes(evt.eventId)) {
    return rejectDecision(
      "REPLAYED_CALLBACK",
      `Callback event ${evt.eventId} was already processed`,
      task,
    );
  }

  const expectedStates = EXPECTED_STATES_BY_GATE[evt.gate];
  if (!expectedStates.includes(task.state)) {
    return rejectDecision(
      "INVALID_STATE",
      `Gate ${evt.gate} is not valid in state ${task.state}`,
      task,
    );
  }

  if (ERIC_ONLY_GATES.has(evt.gate) && evt.actorOpenId !== deps.ericOpenId) {
    const reason = `Only Eric (${deps.ericOpenId}) is authorized to act on ${evt.gate}`;
    deps.store.appendAudit({
      taskId: task.taskId,
      actorOpenId: evt.actorOpenId,
      eventType: "CALLBACK_DENIED",
      fromState: task.state,
      toState: task.state,
      payload: { gate: evt.gate, action: evt.action, reason },
      nowMs,
    });
    return rejectDecision("UNAUTHORIZED_ACTOR", reason, task);
  }

  if (evt.gate === "G4") {
    const issuedAtMs =
      evt.cardIssuedAtMs ??
      (typeof task.metadata.g4IssuedAtMs === "number"
        ? task.metadata.g4IssuedAtMs
        : undefined);
    if (issuedAtMs !== undefined && nowMs - issuedAtMs >= G4_TOKEN_TTL_MS) {
      return rejectDecision(
        "STALE_G4_CARD",
        `G4 approval card expired after ${G4_TOKEN_TTL_MS}ms`,
        task,
      );
    }

    const expectedCommit =
      deps.currentCommitId ??
      (typeof task.metadata.commitId === "string"
        ? task.metadata.commitId
        : undefined);
    if (
      expectedCommit !== undefined &&
      evt.commitId !== undefined &&
      evt.commitId !== expectedCommit
    ) {
      return rejectDecision(
        "SHA_DRIFT",
        `G4 commitId ${evt.commitId} does not match expected ${expectedCommit}`,
        task,
      );
    }

    const expectedIntent =
      deps.expectedIntentHash ??
      (typeof task.metadata.intentHash === "string"
        ? task.metadata.intentHash
        : undefined);
    if (
      expectedIntent !== undefined &&
      evt.intentHash !== undefined &&
      evt.intentHash !== expectedIntent
    ) {
      return rejectDecision(
        "INTENT_DRIFT",
        "G4 intentHash does not match expected release intent",
        task,
      );
    }
  }

  const nextProcessedIds = evt.eventId
    ? [...processedIds, evt.eventId]
    : processedIds;

  let approvalToken: ApprovalTokenRecord | undefined;
  let targetState: WorkflowState;

  if (evt.action === "reject") {
    if (evt.terminate) {
      targetState = "FAILED_OR_ROLLBACK";
    } else if (evt.gate === "G1") {
      targetState = "SPEC_DRAFTING";
    } else if (evt.gate === "G2") {
      targetState = "PLANNING";
    } else if (evt.gate === "G3" || evt.gate === "G4") {
      targetState = "IMPLEMENTING";
    } else {
      targetState = "FAILED_OR_ROLLBACK";
    }
  } else {
    switch (evt.gate) {
      case "G1":
        targetState = task.level === "light" ? "IMPLEMENTING" : "PLANNING";
        break;
      case "G2": {
        approvalToken = deps.store.issueApprovalToken({
          taskId: task.taskId,
          gate: "G2",
          approverOpenId: evt.actorOpenId,
          commitId: evt.commitId,
          intentHash: evt.intentHash,
          issuedAtMs: nowMs,
          messageId: evt.messageId,
        });
        targetState = "IMPLEMENTING";
        break;
      }
      case "G3":
        targetState = "WAIT_RELEASE_APPROVAL";
        break;
      case "G4": {
        const commitId =
          evt.commitId ??
          (typeof task.metadata.commitId === "string"
            ? task.metadata.commitId
            : undefined);
        const intentHash =
          evt.intentHash ??
          (typeof task.metadata.intentHash === "string"
            ? task.metadata.intentHash
            : undefined);
        approvalToken = deps.store.issueApprovalToken({
          taskId: task.taskId,
          gate: "G4",
          approverOpenId: evt.actorOpenId,
          commitId,
          intentHash,
          issuedAtMs: nowMs,
          messageId: evt.messageId,
        });
        targetState = "RELEASING";
        break;
      }
      case "ROLLBACK":
        targetState =
          task.releaseProfile === "v1" ? "ROLLING_BACK" : "FAILED_OR_ROLLBACK";
        break;
    }
  }

  const updated = deps.store.transition(task.taskId, targetState, {
    actorOpenId: evt.actorOpenId,
    nowMs,
    ...(evt.action === "approve" && evt.gate !== "ROLLBACK"
      ? { gateApproved: evt.gate }
      : {}),
    ...(evt.gate === "G3" && evt.action === "approve"
      ? { g4IssuedAtMs: nowMs }
      : {}),
    ...(approvalToken ? { approvalTokenId: approvalToken.tokenId } : {}),
    ...(evt.eventId ? { processedCallbackIds: nextProcessedIds } : {}),
  });

  return {
    accepted: true,
    code: "ACCEPTED",
    reason: `Gate ${evt.gate} ${evt.action}ed -> ${updated.state}`,
    task: updated,
    approvalToken,
  };
}
