import { describe, it, expect } from "vitest";
import { validateSpecDoc, validatePlanDoc } from "../../src/docs/spec-contract.js";
import { backfillLivingSpec } from "../../src/docs/spec-backfill.js";

const validSpec = `# Filter Feature
## Target App & Risk Gate
- app_id: app_17jnvu22b33
- app_type: full_stack
- level: light
- redlines: []
- ddl: false
- permissionsChanged: false
## E2E Acceptance Assertions
- [ ] route=/projects action="filter status=delayed" expect="延期项目" consoleErrors=0
`;

describe("Superpowers 3-layer doc contract", () => {
  it("validates required Vibe extension sections and parses E2E assertions", () => {
    const ok = validateSpecDoc(validSpec);
    expect(ok.valid).toBe(true);
    expect(ok.missingSections).toEqual([]);
    expect(ok.assertions).toHaveLength(1);
    expect(ok.assertions[0]).toEqual({
      route: "/projects",
      action: "filter status=delayed",
      expectText: "延期项目",
      consoleErrors: 0,
    });

    const bad = validateSpecDoc("# Missing sections\nhello");
    expect(bad.valid).toBe(false);
    expect(bad.missingSections).toEqual(["Target App & Risk Gate", "E2E Acceptance Assertions"]);
  });

  it("supports E2E assertions without optional action", () => {
    const specNoAction = `# Home Feature
## Target App & Risk Gate
- app_id: app_17jnvu22b33
- app_type: full_stack
- level: light
- redlines: []
- ddl: false
- permissionsChanged: false
## E2E Acceptance Assertions
- [ ] route=/projects expect="项目台账" consoleErrors=0
`;
    const res = validateSpecDoc(specNoAction);
    expect(res.valid).toBe(true);
    expect(res.assertions).toEqual([
      {
        route: "/projects",
        expectText: "项目台账",
        consoleErrors: 0,
      },
    ]);
  });

  it("rejects unknown actions in E2E assertions", () => {
    const specUnknownAction = `# Bad Action
## Target App & Risk Gate
- app_id: app_17jnvu22b33
- app_type: full_stack
- level: light
- redlines: []
- ddl: false
- permissionsChanged: false
## E2E Acceptance Assertions
- [ ] route=/projects action="eval_js alert(1)" expect="延期项目" consoleErrors=0
`;
    const res = validateSpecDoc(specUnknownAction);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /unknown.*action/i.test(e))).toBe(true);
  });

  it("rejects empty assertions or non-zero consoleErrors", () => {
    const emptyAssertions = `# Empty Assertions
## Target App & Risk Gate
- app_id: app_17jnvu22b33
- app_type: full_stack
- level: light
- redlines: []
- ddl: false
- permissionsChanged: false
## E2E Acceptance Assertions
`;
    const resEmpty = validateSpecDoc(emptyAssertions);
    expect(resEmpty.valid).toBe(false);
    expect(resEmpty.assertions).toEqual([]);

    const nonZeroConsoleErrors = `# Non-zero Console Errors
## Target App & Risk Gate
- app_id: app_17jnvu22b33
- app_type: full_stack
- level: light
- redlines: []
- ddl: false
- permissionsChanged: false
## E2E Acceptance Assertions
- [ ] route=/projects expect="项目台账" consoleErrors=1
`;
    const resErr = validateSpecDoc(nonZeroConsoleErrors);
    expect(resErr.valid).toBe(false);
  });

  it("rejects missing risk gate fields", () => {
    const missingRisk = `# Missing Risk Fields
## Target App & Risk Gate
- app_id: app_17jnvu22b33
- level: light
## E2E Acceptance Assertions
- [ ] route=/projects expect="项目台账" consoleErrors=0
`;
    const res = validateSpecDoc(missingRisk);
    expect(res.valid).toBe(false);
    expect(res.errors.some((e) => /ddl/i.test(e))).toBe(true);
    expect(res.errors.some((e) => /permissionsChanged/i.test(e))).toBe(true);
  });

  it("requires **Spec:** pointer and at least one TDD Task in plan docs", () => {
    const plan = `# Plan\n**Spec:** docs/superpowers/specs/2026-12-12-filter-design.md\n### Task 1: Add filter\n- [ ] Step 1: Write filter test and observe failure\n- [ ] Step 2: Implement filter\n- [ ] Step 3: Run filter test and verify PASS`;
    const res = validatePlanDoc(plan, { specExists: () => true });
    expect(res.valid).toBe(true);
    expect(res.specPointer).toBe("docs/superpowers/specs/2026-12-12-filter-design.md");
    expect(res.taskCount).toBe(1);
    expect(res.errors).toEqual([]);
  });

  it("rejects unresolved spec links and incomplete test-first steps in plan docs", () => {
    const plan = `# Plan\n**Spec:** docs/superpowers/specs/missing.md\n### Task 1: Add filter\n- [ ] Step 1: Write filter test and observe failure\n- [ ] Step 2: Implement filter\n- [ ] Step 3: Run filter test and verify PASS`;
    const unresolved = validatePlanDoc(plan, { specExists: () => false });
    expect(unresolved.valid).toBe(false);
    expect(unresolved.errors.some((e) => /spec/i.test(e))).toBe(true);

    const noSpecPointer = `# Plan\n### Task 1: Add filter\n- [ ] Step 1: Write filter test and observe failure\n- [ ] Step 2: Implement filter\n- [ ] Step 3: Run filter test and verify PASS`;
    const missingSpec = validatePlanDoc(noSpecPointer, { specExists: () => true });
    expect(missingSpec.valid).toBe(false);

    const incompleteTdd = `# Plan\n**Spec:** docs/superpowers/specs/2026-12-12-filter-design.md\n### Task 1: Add filter\n- [ ] Step 1: Implement filter directly`;
    const badTdd = validatePlanDoc(incompleteTdd, { specExists: () => true });
    expect(badTdd.valid).toBe(false);
    expect(badTdd.errors.some((e) => /test-first/i.test(e))).toBe(true);
  });

  it("backfills living docs/spec.md regression checklist and changelog idempotently", () => {
    const living = `# Living Spec\n## E2E Regression Checklist\n- [ ] route=/ expect="首页"\n## Changelog\n`;
    const updated = backfillLivingSpec(living, validSpec, {
      releaseId: "rel_42",
      specPath: "docs/superpowers/specs/2026-12-12-filter-design.md",
      date: "2026-12-12",
      summary: "增加状态筛选",
    });
    expect(updated).toContain('route=/projects action="filter status=delayed"');
    expect(updated).toContain("rel_42");

    const twice = backfillLivingSpec(updated, validSpec, {
      releaseId: "rel_42",
      specPath: "docs/superpowers/specs/2026-12-12-filter-design.md",
      date: "2026-12-12",
      summary: "增加状态筛选",
    });
    expect(twice).toBe(updated);
    expect(twice.match(/rel_42/g)).toHaveLength(1);
  });
});
