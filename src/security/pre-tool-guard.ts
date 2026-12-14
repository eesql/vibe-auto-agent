import path from "node:path";

export type ActorProfile =
  | "local_dev_no_prod_cli"
  | "read_only"
  | "release_adapter"
  | "orchestrator";

export type ApprovalGate = "G2" | "G4" | "SINGLE_HIGH_RISK";

export interface ApprovalToken {
  tokenId: string;
  taskId: string;
  gate: ApprovalGate;
  approverOpenId: string;
  commitId?: string;
  intentHash?: string;
  consumedAtMs?: number;
  expiresAtMs: number;
}

export interface CommandGuardRequest {
  actorProfile: ActorProfile;
  command: string;
  args: string[];
  ericOpenId: string;
  currentCommitId?: string;
  approvalToken?: ApprovalToken;
  expectedIntentHash?: string;
}

export type GuardDenyCode =
  | "MISSING_ENVIRONMENT"
  | "DUPLICATE_ENVIRONMENT"
  | "INVALID_ENVIRONMENT"
  | "FORBIDDEN_ENVIRONMENT_FLAG"
  | "UNAUTHORIZED_ONLINE_TARGET"
  | "FORBIDDEN_FORCE_PUSH"
  | "FORBIDDEN_HTML_PUBLISH"
  | "HARNESS_FORBIDDEN_YES"
  | "HARNESS_FORBIDDEN_PROD_COMMAND"
  | "READ_ONLY_FORBIDDEN_WRITE"
  | "NON_WAIVABLE_REQUIRES_SINGLE_CONFIRM"
  | "MISSING_APPROVAL_TOKEN"
  | "REUSED_APPROVAL_TOKEN"
  | "EXPIRED_APPROVAL_TOKEN"
  | "UNAUTHORIZED_APPROVER"
  | "COMMIT_MISMATCH"
  | "INVALID_APPROVAL_GATE"
  | "INTENT_HASH_MISMATCH"
  | "UNKNOWN_WRITE_COMMAND";

export type GuardDecision =
  | { allowed: true }
  | { allowed: false; code: GuardDenyCode; reason: string };

export const NON_WAIVABLE_COMMANDS = [
  "+delete",
  "+cache-clear",
  "+db-recovery-apply",
] as const;

const ENV_SELECTABLE_WRITES = new Set(["+db-execute", "+env-set"]);

const PROD_OR_PERMISSION_WRITES = new Set([
  "+role-member-add",
  "+role-member-remove",
  "+access-scope-set",
  "+automation-enable",
]);

const HARNESS_FORBIDDEN_COMMANDS = new Set([
  "+release-create",
  "+access-scope-set",
  "+automation-enable",
  "+db-env-migrate",
  "+role-member-add",
  "+role-member-remove",
  "+delete",
  "+cache-clear",
  "+db-recovery-apply",
]);

const SAFE_READ_COMMANDS = new Set([
  "+env-pull",
  "+db-env-diff",
  "+info",
  "+list",
  "+status",
  "+logs",
  "+version",
]);

const GIT_READ_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-remote",
  "fetch",
  "describe",
]);

type EnvParseResult =
  | { status: "missing" }
  | { status: "duplicate" }
  | { status: "invalid"; value: string }
  | { status: "valid"; value: "dev" | "online" };

function deny(code: GuardDenyCode, reason: string): GuardDecision {
  return { allowed: false, code, reason };
}

function isHarnessOrReadOnly(profile: ActorProfile): boolean {
  return profile === "local_dev_no_prod_cli" || profile === "read_only";
}

function parseEnvironmentFlag(args: string[]): EnvParseResult {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--environment" || arg === "-e") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) {
        values.push("");
      } else {
        values.push(next);
        i += 1;
      }
    } else if (arg.startsWith("--environment=")) {
      values.push(arg.slice("--environment=".length));
    } else if (arg.startsWith("-e=")) {
      values.push(arg.slice("-e=".length));
    }
  }

  if (values.length === 0) return { status: "missing" };
  if (values.length > 1) return { status: "duplicate" };

  const value = values[0];
  if (value !== "dev" && value !== "online") {
    return { status: "invalid", value };
  }
  return { status: "valid", value };
}

interface TokenValidationOptions {
  allowedGates: readonly ApprovalGate[];
  missingCode: GuardDenyCode;
  wrongGateCode: GuardDenyCode;
  requireCommitMatch?: boolean;
}

function validateToken(
  req: CommandGuardRequest,
  nowMs: number,
  opts: TokenValidationOptions,
): GuardDecision | null {
  const token = req.approvalToken;
  if (!token) {
    return deny(opts.missingCode, "Approval token is required for this operation");
  }
  if (token.consumedAtMs !== undefined) {
    return deny(
      "REUSED_APPROVAL_TOKEN",
      `Approval token ${token.tokenId} has already been consumed`,
    );
  }
  if (token.approverOpenId !== req.ericOpenId) {
    return deny(
      "UNAUTHORIZED_APPROVER",
      `Approver ${token.approverOpenId} is not authorized`,
    );
  }
  if (nowMs >= token.expiresAtMs) {
    return deny(
      "EXPIRED_APPROVAL_TOKEN",
      `Approval token ${token.tokenId} expired at ${token.expiresAtMs}`,
    );
  }
  if (!opts.allowedGates.includes(token.gate)) {
    return deny(
      opts.wrongGateCode,
      `Gate ${token.gate} is not permitted; expected ${opts.allowedGates.join(" or ")}`,
    );
  }
  if (
    opts.requireCommitMatch &&
    (req.currentCommitId !== undefined || token.commitId !== undefined) &&
    token.commitId !== req.currentCommitId
  ) {
    return deny(
      "COMMIT_MISMATCH",
      `Token commit ${token.commitId ?? "<none>"} does not match ${req.currentCommitId ?? "<none>"}`,
    );
  }
  if (
    req.expectedIntentHash !== undefined &&
    token.intentHash !== undefined &&
    token.intentHash !== req.expectedIntentHash
  ) {
    return deny("INTENT_HASH_MISMATCH", "Approval token intentHash mismatch");
  }
  return null;
}

function findGitSubcommand(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree") {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return undefined;
}

function validateGitCommand(req: CommandGuardRequest): GuardDecision {
  const subcommand = findGitSubcommand(req.args);
  if (subcommand === "push") {
    if (req.args.some((a) => a === "--force" || a === "-f")) {
      return deny("FORBIDDEN_FORCE_PUSH", "git push --force / -f is permanently blocked");
    }
    if (req.actorProfile === "read_only") {
      return deny("READ_ONLY_FORBIDDEN_WRITE", "read_only profile cannot run git push");
    }
    if (
      req.actorProfile === "local_dev_no_prod_cli" &&
      req.args.some((a) => a === "miaoda" || a.startsWith("miaoda/"))
    ) {
      return deny(
        "HARNESS_FORBIDDEN_PROD_COMMAND",
        "Coding harness profile cannot push to miaoda remote",
      );
    }
    return { allowed: true };
  }

  if (
    req.actorProfile === "read_only" &&
    subcommand !== undefined &&
    !GIT_READ_SUBCOMMANDS.has(subcommand)
  ) {
    return deny(
      "READ_ONLY_FORBIDDEN_WRITE",
      `read_only profile cannot run git ${subcommand}`,
    );
  }

  return { allowed: true };
}

function isNonWaivableCommand(plusCmd: string, args: string[]): boolean {
  if ((NON_WAIVABLE_COMMANDS as readonly string[]).includes(plusCmd)) {
    return true;
  }
  return plusCmd === "+role-member-remove" && args.includes("--all");
}

function validateLarkCliCommand(req: CommandGuardRequest, nowMs: number): GuardDecision {
  if (
    isHarnessOrReadOnly(req.actorProfile) &&
    (req.args.includes("--yes") || req.args.includes("-y"))
  ) {
    return deny(
      "HARNESS_FORBIDDEN_YES",
      `${req.actorProfile} profile cannot pass --yes`,
    );
  }

  const plusCmd = req.args.find((a) => a.startsWith("+"));
  if (!plusCmd) {
    return { allowed: true };
  }

  if (plusCmd === "+html-publish") {
    return deny("FORBIDDEN_HTML_PUBLISH", "+html-publish is permanently forbidden");
  }

  if (isHarnessOrReadOnly(req.actorProfile) && HARNESS_FORBIDDEN_COMMANDS.has(plusCmd)) {
    return deny(
      "HARNESS_FORBIDDEN_PROD_COMMAND",
      `${req.actorProfile} profile cannot execute ${plusCmd}`,
    );
  }

  if (isNonWaivableCommand(plusCmd, req.args)) {
    if (plusCmd === "+cache-clear") {
      const env = parseEnvironmentFlag(req.args);
      if (env.status === "missing") {
        return deny("MISSING_ENVIRONMENT", `${plusCmd} requires --environment`);
      }
      if (env.status === "duplicate") {
        return deny("DUPLICATE_ENVIRONMENT", `${plusCmd} received duplicate --environment`);
      }
      if (env.status === "invalid") {
        return deny("INVALID_ENVIRONMENT", `Invalid environment "${env.value}"`);
      }
    }

    const tokenErr = validateToken(req, nowMs, {
      allowedGates: ["SINGLE_HIGH_RISK"],
      missingCode: "NON_WAIVABLE_REQUIRES_SINGLE_CONFIRM",
      wrongGateCode: "NON_WAIVABLE_REQUIRES_SINGLE_CONFIRM",
    });
    return tokenErr ?? { allowed: true };
  }

  if (ENV_SELECTABLE_WRITES.has(plusCmd)) {
    const env = parseEnvironmentFlag(req.args);
    if (env.status === "missing") {
      return deny("MISSING_ENVIRONMENT", `${plusCmd} requires --environment`);
    }
    if (env.status === "duplicate") {
      return deny("DUPLICATE_ENVIRONMENT", `${plusCmd} received duplicate --environment`);
    }
    if (env.status === "invalid") {
      return deny("INVALID_ENVIRONMENT", `Invalid environment "${env.value}"`);
    }
    if (req.actorProfile === "read_only") {
      return deny("READ_ONLY_FORBIDDEN_WRITE", `read_only profile cannot run ${plusCmd}`);
    }
    if (env.value === "online") {
      if (req.actorProfile === "local_dev_no_prod_cli") {
        return deny(
          "HARNESS_FORBIDDEN_PROD_COMMAND",
          `local_dev_no_prod_cli cannot target online environment`,
        );
      }
      const tokenErr = validateToken(req, nowMs, {
        allowedGates: ["G4", "SINGLE_HIGH_RISK"],
        missingCode: "UNAUTHORIZED_ONLINE_TARGET",
        wrongGateCode: "UNAUTHORIZED_ONLINE_TARGET",
        requireCommitMatch: true,
      });
      return tokenErr ?? { allowed: true };
    }
    if (req.approvalToken) {
      const tokenErr = validateToken(req, nowMs, {
        allowedGates: ["G2", "G4", "SINGLE_HIGH_RISK"],
        missingCode: "MISSING_APPROVAL_TOKEN",
        wrongGateCode: "INVALID_APPROVAL_GATE",
      });
      if (tokenErr) return tokenErr;
    }
    return { allowed: true };
  }

  if (plusCmd === "+db-env-migrate") {
    const env = parseEnvironmentFlag(req.args);
    if (env.status !== "missing") {
      return deny(
        "FORBIDDEN_ENVIRONMENT_FLAG",
        "+db-env-migrate is fixed dev-to-online and must not pass --environment",
      );
    }
    const tokenErr = validateToken(req, nowMs, {
      allowedGates: ["G4"],
      missingCode: "MISSING_APPROVAL_TOKEN",
      wrongGateCode: "INVALID_APPROVAL_GATE",
      requireCommitMatch: true,
    });
    return tokenErr ?? { allowed: true };
  }

  if (plusCmd === "+release-create") {
    const tokenErr = validateToken(req, nowMs, {
      allowedGates: ["G4"],
      missingCode: "MISSING_APPROVAL_TOKEN",
      wrongGateCode: "INVALID_APPROVAL_GATE",
      requireCommitMatch: true,
    });
    return tokenErr ?? { allowed: true };
  }

  if (PROD_OR_PERMISSION_WRITES.has(plusCmd)) {
    const tokenErr = validateToken(req, nowMs, {
      allowedGates: ["G4", "SINGLE_HIGH_RISK"],
      missingCode: "MISSING_APPROVAL_TOKEN",
      wrongGateCode: "INVALID_APPROVAL_GATE",
    });
    return tokenErr ?? { allowed: true };
  }

  if (SAFE_READ_COMMANDS.has(plusCmd)) {
    return { allowed: true };
  }

  return deny("UNKNOWN_WRITE_COMMAND", `Unknown or unapproved command: ${plusCmd}`);
}

/**
 * Validates command execution against dual-layer security guardrails before dispatch.
 */
export function validateCommandExecution(
  req: CommandGuardRequest,
  nowMs: number = Date.now(),
): GuardDecision {
  const bin = path.basename(req.command);
  if (bin === "git") {
    return validateGitCommand(req);
  }
  if (bin === "lark-cli") {
    return validateLarkCliCommand(req, nowMs);
  }
  return { allowed: true };
}
