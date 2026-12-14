import { runLarkCli } from "../lark/cli-runner.js";

export type FindingSeverity = "critical" | "warning" | "info";

export type PermissionLayer =
  | "access_scope"
  | "collaborator"
  | "role"
  | "role_member";

export interface PermissionFinding {
  severity: FindingSeverity;
  layer: PermissionLayer;
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export type RunCliFn = (args: string[]) => Promise<unknown>;

export interface AuditFourPermissionsOptions {
  runCli?: RunCliFn;
  isLiveApp?: boolean;
  coreRoles?: string[];
}

export interface AuditedRole {
  roleId: string;
  code: string;
  name?: string;
  members: Record<string, unknown>[];
}

export interface AuditFourPermissionsResult {
  passed: boolean;
  appId: string;
  accessScope: {
    scope: string;
    targets: unknown[];
  };
  collaborators: Record<string, unknown>[];
  roles: AuditedRole[];
  findings: PermissionFinding[];
}

const CREATOR_ONLY_SCOPES = new Set([
  "",
  "creator",
  "creator_only",
  "owner",
  "self",
  "private",
]);

function unwrapPayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  if (obj.ok === true && obj.data && typeof obj.data === "object") {
    return obj.data as Record<string, unknown>;
  }
  return obj;
}

function extractItems(payload: Record<string, unknown>): Record<string, unknown>[] {
  const candidates = [payload.items, payload.list, payload.members, payload.roles];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate.filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object",
      );
    }
  }
  return [];
}

function extractMemberId(member: Record<string, unknown>): string {
  for (const key of ["id", "member_id", "open_id", "chat_id", "user_id"]) {
    const val = member[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  return "";
}

function extractRoleCode(role: Record<string, unknown>): string {
  for (const key of ["code", "role_code", "name"]) {
    const val = role[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  return "";
}

function extractRoleId(role: Record<string, unknown>): string {
  for (const key of ["role_id", "id"]) {
    const val = role[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  return "";
}

/**
 * Read-only four-permission auditor for Spark/Miaoda apps.
 * Inspects +access-scope-get, +member-list, +role-list, and +role-member-list
 * without mutating any state.
 */
export async function auditFourPermissions(
  appId: string,
  opts: AuditFourPermissionsOptions = {},
): Promise<AuditFourPermissionsResult> {
  const runCli: RunCliFn =
    opts.runCli ?? ((args) => runLarkCli(args, { identity: "user" }));
  const isLiveApp = opts.isLiveApp ?? true;
  const coreRoles = new Set(opts.coreRoles ?? ["sys_admin"]);
  const findings: PermissionFinding[] = [];

  // 1. Runtime access scope (+access-scope-get)
  const scopePayload = unwrapPayload(
    await runCli(["apps", "+access-scope-get", "--app-id", appId]),
  );
  const scope =
    typeof scopePayload.scope === "string"
      ? scopePayload.scope.trim().toLowerCase()
      : "";
  const targets = Array.isArray(scopePayload.targets) ? scopePayload.targets : [];

  // 2. Collaborators (+member-list)
  const memberPayload = unwrapPayload(
    await runCli(["apps", "+member-list", "--app-id", appId]),
  );
  const collaborators = extractItems(memberPayload);

  // 3. Business roles (+role-list) and members (+role-member-list)
  const roleListPayload = unwrapPayload(
    await runCli(["apps", "+role-list", "--app-id", appId, "--page-size", "100"]),
  );
  const rawRoles = extractItems(roleListPayload);
  const roles: AuditedRole[] = [];
  const seenRoleCodes = new Set<string>();

  for (const rawRole of rawRoles) {
    const roleId = extractRoleId(rawRole);
    const code = extractRoleCode(rawRole);
    const name = typeof rawRole.name === "string" ? rawRole.name : undefined;
    if (code) {
      seenRoleCodes.add(code);
    }
    if (roleId) {
      seenRoleCodes.add(roleId);
    }

    const roleMembersPayload = roleId
      ? unwrapPayload(
          await runCli([
            "apps",
            "+role-member-list",
            "--app-id",
            appId,
            "--role-id",
            roleId,
          ]),
        )
      : {};
    const members = extractItems(roleMembersPayload);

    roles.push({ roleId, code, name, members });

    // Flag oc_* chat IDs mistakenly added to sys_admin
    if (code === "sys_admin") {
      for (const member of members) {
        const memberId = extractMemberId(member);
        const memberType =
          typeof member.member_type === "string"
            ? member.member_type
            : typeof member.type === "string"
              ? member.type
              : "";
        if (
          memberId.startsWith("oc_") ||
          memberType === "chat" ||
          memberType === "openchat"
        ) {
          findings.push({
            severity: "critical",
            layer: "role_member",
            code: "CHAT_IN_SYS_ADMIN",
            message: `Chat group "${memberId || "unknown"}" is mistakenly assigned to sys_admin role`,
            details: { roleId, memberId, memberType },
          });
        }
      }
    }

    // Flag zero-member roles
    if (members.length === 0) {
      const isCore = coreRoles.has(code);
      findings.push({
        severity: isCore ? "critical" : "warning",
        layer: "role_member",
        code: isCore ? "EMPTY_CORE_ROLE" : "EMPTY_ROLE",
        message: `${isCore ? "Core role" : "Role"} "${code || roleId}" has 0 members`,
        details: { roleId, code },
      });
    }
  }

  // Flag missing core roles
  for (const requiredRole of coreRoles) {
    if (!seenRoleCodes.has(requiredRole)) {
      findings.push({
        severity: "critical",
        layer: "role",
        code: "MISSING_CORE_ROLE",
        message: `Core role "${requiredRole}" is missing from app roles`,
        details: { roleCode: requiredRole },
      });
    }
  }

  // Flag creator-only scope on live apps
  if (isLiveApp) {
    if (CREATOR_ONLY_SCOPES.has(scope)) {
      findings.push({
        severity: "critical",
        layer: "access_scope",
        code: "CREATOR_ONLY_SCOPE",
        message: `Live app access scope is creator-only ("${scope || "unset"}"); target users cannot open it`,
        details: { scope },
      });
    } else if (scope === "specific" && targets.length <= 1) {
      findings.push({
        severity: "critical",
        layer: "access_scope",
        code: "CREATOR_ONLY_SCOPE",
        message: `Live app access scope is "specific" with ${targets.length} target(s); target users cannot open it`,
        details: { scope, targetCount: targets.length },
      });
    }
  }

  const passed = !findings.some((f) => f.severity === "critical");

  return {
    passed,
    appId,
    accessScope: { scope, targets },
    collaborators,
    roles,
    findings,
  };
}
