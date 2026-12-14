import fs from "node:fs";

export interface E2EAssertion {
  route: string;
  action?: string;
  expectText: string;
  consoleErrors: 0;
}

export interface SpecValidationResult {
  valid: boolean;
  missingSections: string[];
  assertions: E2EAssertion[];
  errors: string[];
}

export interface PlanValidationResult {
  valid: boolean;
  specPointer?: string;
  taskCount: number;
  errors: string[];
}

export interface PlanValidationDeps {
  specExists(path: string): boolean;
}

export const REQUIRED_SPEC_SECTIONS = [
  "Target App & Risk Gate",
  "E2E Acceptance Assertions",
] as const;

export const REQUIRED_RISK_FIELDS = [
  "app_id",
  "app_type",
  "level",
  "redlines",
  "ddl",
  "permissionsChanged",
] as const;

export const ALLOWED_E2E_ACTIONS = new Set([
  "filter",
  "click",
  "fill",
  "submit",
  "select",
  "navigate",
  "open",
  "toggle",
  "search",
  "sort",
  "check",
  "uncheck",
  "hover",
  "type",
  "focus",
  "blur",
  "clear",
  "press",
  "create",
  "update",
  "edit",
  "delete",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function extractSectionBody(markdown: string, headingTitle: string): string | null {
  const lines = markdown.split(/\r?\n/);
  const headingRegex = new RegExp(`^##\\s+${escapeRegExp(headingTitle)}\\s*$`);
  const startIdx = lines.findIndex((line) => headingRegex.test(line));
  if (startIdx === -1) {
    return null;
  }

  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  return lines.slice(startIdx + 1, endIdx).join("\n");
}

function parseKeyValueTokens(text: string): Record<string, string> {
  const tokens: Record<string, string> = {};
  const tokenRegex = /([A-Za-z0-9_]+)=(?:"([^"]*)"|'([^']*)'|(\S+))/g;
  for (const match of text.matchAll(tokenRegex)) {
    const key = match[1];
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    tokens[key] = value;
  }
  return tokens;
}

export function formatE2EAssertion(assertion: E2EAssertion): string {
  const parts = [`route=${assertion.route}`];
  if (assertion.action !== undefined) {
    parts.push(`action="${assertion.action}"`);
  }
  parts.push(`expect="${assertion.expectText}"`);
  parts.push(`consoleErrors=${assertion.consoleErrors}`);
  return `- [ ] ${parts.join(" ")}`;
}

export function parseAssertionLine(line: string): { assertion?: E2EAssertion; error?: string } {
  const trimmed = line.trim();
  const content = trimmed.replace(/^[-*]\s+(?:\[[ xX]\]\s+)?/, "");
  const tokens = parseKeyValueTokens(content);

  const route = tokens.route?.trim();
  if (!route || !route.startsWith("/")) {
    return { error: `Invalid or missing route in assertion: "${trimmed}"` };
  }

  const expectText = tokens.expect?.trim();
  if (!expectText) {
    return { error: `Missing expect text in assertion: "${trimmed}"` };
  }

  if (tokens.consoleErrors !== "0") {
    return { error: `Assertion must specify consoleErrors=0: "${trimmed}"` };
  }

  const action = tokens.action?.trim();
  if (tokens.action !== undefined) {
    if (!action) {
      return { error: `Empty action in assertion: "${trimmed}"` };
    }
    const verb = action.split(/[\s:]+/)[0]?.toLowerCase() ?? "";
    if (!ALLOWED_E2E_ACTIONS.has(verb)) {
      return { error: `Unknown E2E action "${action}" in assertion: "${trimmed}"` };
    }
  }

  const assertion: E2EAssertion = {
    route,
    ...(action !== undefined ? { action } : {}),
    expectText,
    consoleErrors: 0,
  };
  return { assertion };
}

export function parseE2EAssertionsSection(sectionBody: string): {
  assertions: E2EAssertion[];
  errors: string[];
} {
  const assertions: E2EAssertion[] = [];
  const errors: string[] = [];

  for (const line of sectionBody.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (!/^[-*]\s+/.test(trimmed)) {
      continue;
    }
    const parsed = parseAssertionLine(trimmed);
    if (parsed.error) {
      errors.push(parsed.error);
    } else if (parsed.assertion) {
      assertions.push(parsed.assertion);
    }
  }

  return { assertions, errors };
}

export function validateSpecDoc(markdown: string): SpecValidationResult {
  const missingSections: string[] = [];
  const errors: string[] = [];
  let assertions: E2EAssertion[] = [];

  const riskBody = extractSectionBody(markdown, REQUIRED_SPEC_SECTIONS[0]);
  if (riskBody === null) {
    missingSections.push(REQUIRED_SPEC_SECTIONS[0]);
  } else {
    const fields = new Map<string, string>();
    for (const line of riskBody.split(/\r?\n/)) {
      const match = line.match(/^\s*(?:[-*]\s+)?([A-Za-z0-9_]+)\s*:\s*(.*)$/);
      if (match) {
        fields.set(match[1], match[2].trim());
      }
    }
    for (const field of REQUIRED_RISK_FIELDS) {
      const val = fields.get(field);
      if (!val) {
        errors.push(`Missing risk gate field: ${field}`);
      }
    }
  }

  const assertionsBody = extractSectionBody(markdown, REQUIRED_SPEC_SECTIONS[1]);
  if (assertionsBody === null) {
    missingSections.push(REQUIRED_SPEC_SECTIONS[1]);
  } else {
    const parsed = parseE2EAssertionsSection(assertionsBody);
    assertions = parsed.assertions;
    errors.push(...parsed.errors);
    if (assertions.length === 0 && parsed.errors.length === 0) {
      errors.push("E2E Acceptance Assertions must contain at least one assertion");
    }
  }

  return {
    valid: missingSections.length === 0 && errors.length === 0 && assertions.length > 0,
    missingSections,
    assertions,
    errors,
  };
}

export function validatePlanDoc(
  markdown: string,
  deps: PlanValidationDeps = { specExists: (p) => fs.existsSync(p) },
): PlanValidationResult {
  const errors: string[] = [];

  const specMatch = markdown.match(/^\*\*Spec:\*\*\s*(.+)$/m);
  const rawPointer = specMatch?.[1]?.trim().replace(/^`|`$/g, "");
  const specPointer = rawPointer || undefined;

  if (!specPointer) {
    errors.push("Missing **Spec:** pointer");
  } else if (!deps.specExists(specPointer)) {
    errors.push(`Unresolved **Spec:** link: ${specPointer}`);
  }

  const lines = markdown.split(/\r?\n/);
  const taskIndices: Array<{ taskNum: string; lineIdx: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^###\s+Task\s+(\d+)\s*:/);
    if (match) {
      taskIndices.push({ taskNum: match[1], lineIdx: i });
    }
  }

  if (taskIndices.length === 0) {
    errors.push("Plan must contain at least one ### Task N: heading");
  }

  for (let idx = 0; idx < taskIndices.length; idx++) {
    const { taskNum, lineIdx } = taskIndices[idx];
    const nextTaskIdx =
      idx + 1 < taskIndices.length ? taskIndices[idx + 1].lineIdx : lines.length;

    let endIdx = nextTaskIdx;
    for (let j = lineIdx + 1; j < nextTaskIdx; j++) {
      if (/^##\s+/.test(lines[j])) {
        endIdx = j;
        break;
      }
    }

    const taskLines = lines.slice(lineIdx + 1, endIdx);
    const steps = taskLines
      .map((l) => l.trim())
      .filter((l) => /^[-*]\s+(?:\[[ xX]\]\s+)?/.test(l));

    const hasTestFirst = steps.some(
      (s) => /test/i.test(s) && /(write|fail|failure|red)/i.test(s),
    );
    const hasFailureObservation = steps.some((s) => /(fail|failure|red)/i.test(s));
    const hasVerifyPass = steps.some((s) => /(pass|verify|green)/i.test(s));

    if (steps.length < 3 || !hasTestFirst || !hasFailureObservation || !hasVerifyPass) {
      errors.push(`Task ${taskNum} has incomplete test-first steps`);
    }
  }

  return {
    valid: errors.length === 0,
    ...(specPointer !== undefined ? { specPointer } : {}),
    taskCount: taskIndices.length,
    errors,
  };
}
