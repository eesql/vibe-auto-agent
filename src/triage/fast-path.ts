export type RedlineId = "R1" | "R2" | "R3" | "R4";

export interface FastPathScanResult {
  matchedRedlines: RedlineId[];
  reasons: string[];
}

interface RedlineRule {
  id: Exclude<RedlineId, "R4">;
  pattern: RegExp;
  reason: string;
}

const FAST_PATH_RULES: readonly RedlineRule[] = [
  // R1: Destructive DDL, non-waivable delete commands, or cross-app coupling
  {
    id: "R1",
    pattern: /\bDROP\s+(?:TABLE|COLUMN|DATABASE|SCHEMA|INDEX|VIEW)\b/i,
    reason: "R1: Destructive DDL (DROP) detected",
  },
  {
    id: "R1",
    pattern: /\bTRUNCATE\s+(?:TABLE\s+)?\w+/i,
    reason: "R1: Destructive DDL (TRUNCATE) detected",
  },
  {
    id: "R1",
    pattern: /\bALTER\b[\s\S]{0,120}\b(?:ALTER\s+COLUMN|MODIFY\s+COLUMN|DROP\s+COLUMN|TYPE)\b/i,
    reason: "R1: Destructive column alteration (ALTER ... TYPE/DROP/MODIFY) detected",
  },
  {
    id: "R1",
    pattern: /删除列|列类型重构|删表|清空表|破坏性\s*DDL/i,
    reason: "R1: Destructive schema change requested",
  },
  {
    id: "R1",
    pattern: /\+delete\b|\+role-member-remove\s+--all|\+db-recovery-apply\b|\+cache-clear\b/i,
    reason: "R1: Non-waivable destructive CLI command detected",
  },
  {
    id: "R1",
    pattern: /跨应用[\s\S]{0,20}(?:分布式事务|事务|耦合|同步)|cross[- ]app\s+(?:transaction|coupling|distributed)/i,
    reason: "R1: Cross-app coupling or distributed transaction detected",
  },

  // R2: Spark hard limits (Cron < 30m, public scope, custom container/protocol)
  {
    id: "R2",
    pattern: /每\s*(?:[1-9]|[12][0-9])(?=\s*分钟)\s*分钟/,
    reason: "R2: Cron interval < 30 minutes violates Spark hard limit",
  },
  {
    id: "R2",
    pattern: /\bevery\s+(?:[1-9]|[12][0-9])\s*(?:m|min|mins|minute|minutes)\b/i,
    reason: "R2: Cron interval < 30 minutes violates Spark hard limit",
  },
  {
    id: "R2",
    pattern: /--scope\s+public\b|全网公开|公开访问/i,
    reason: "R2: Public scope exposure violates tenant boundary",
  },
  {
    id: "R2",
    pattern: /自定义容器|custom\s+container|\b(?:tcp|grpc)\b/i,
    reason: "R2: Custom container or raw TCP/gRPC protocol violates Spark runtime limits",
  },

  // R3: Core approval engine, RBAC, finance, bonus, payroll rewrite
  {
    id: "R3",
    pattern: /核心审批|审批引擎|approval\s+engine/i,
    reason: "R3: Core approval engine modification requires human architecture review",
  },
  {
    id: "R3",
    pattern: /\bRBAC\b|权限重构|鉴权重构|core\s+authz/i,
    reason: "R3: Core RBAC/authz refactor requires human review",
  },
  {
    id: "R3",
    pattern: /奖金池|绩效考核|薪酬|工资核算|财务核算|核心财务|\b(?:payroll|bonus\s+pool|finance\s+core)\b/i,
    reason: "R3: Finance/bonus/payroll domain logic requires human review",
  },
];

/**
 * Deterministically scans untrusted requirement text for R1-R3 redlines.
 * Pure string matching only; never executes or interprets embedded commands.
 */
export function scanFastPathRedlines(text: string): FastPathScanResult {
  const matchedSet = new Set<RedlineId>();
  const reasons: string[] = [];

  for (const rule of FAST_PATH_RULES) {
    if (rule.pattern.test(text)) {
      matchedSet.add(rule.id);
      if (!reasons.includes(rule.reason)) {
        reasons.push(rule.reason);
      }
    }
  }

  return {
    matchedRedlines: Array.from(matchedSet),
    reasons,
  };
}
