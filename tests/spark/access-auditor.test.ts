import { describe, it, expect, vi } from "vitest";
import { auditFourPermissions } from "../../src/spark/access-auditor.js";
import { runPilotPreflight } from "../../scripts/pilot-preflight.js";

describe("auditFourPermissions", () => {
  it("flags chat group oc_xxx mistakenly added to sys_admin role", async () => {
    const cli = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, scope: "org" }) // +access-scope-get
      .mockResolvedValueOnce({ ok: true, items: [] }) // +member-list
      .mockResolvedValueOnce({
        ok: true,
        items: [{ role_id: "r_admin", code: "sys_admin" }],
      }) // +role-list
      .mockResolvedValueOnce({
        ok: true,
        items: [{ member_type: "chat", id: "oc_group_1" }],
      }); // +role-member-list

    const audit = await auditFourPermissions("app_17jnvu22b33", { runCli: cli });
    expect(audit.passed).toBe(false);
    expect(audit.findings[0].severity).toBe("critical");
    expect(audit.findings[0].message).toContain("oc_group_1");
  });

  it("flags zero-member core roles", async () => {
    const cli = vi
      .fn()
      .mockResolvedValueOnce({ scope: "tenant" }) // +access-scope-get (unwrapped data)
      .mockResolvedValueOnce({ items: [{ member_type: "user", id: "ou_1" }] }) // +member-list
      .mockResolvedValueOnce({
        items: [
          { role_id: "r_admin", code: "sys_admin" },
          { role_id: "r_emp", code: "employee" },
        ],
      }) // +role-list
      .mockResolvedValueOnce({
        items: [{ member_type: "user", id: "ou_admin_1" }],
      }) // +role-member-list r_admin
      .mockResolvedValueOnce({ items: [] }); // +role-member-list r_emp

    const audit = await auditFourPermissions("app_17jnvu22b33", {
      runCli: cli,
      coreRoles: ["sys_admin", "employee"],
    });
    expect(audit.passed).toBe(false);
    expect(
      audit.findings.some(
        (f) => f.severity === "critical" && f.layer === "role_member" && f.message.includes("employee"),
      ),
    ).toBe(true);
  });

  it("flags creator-only scope on live apps", async () => {
    const cli = vi
      .fn()
      .mockResolvedValueOnce({ scope: "creator" }) // +access-scope-get
      .mockResolvedValueOnce({ items: [{ member_type: "user", id: "ou_1" }] }) // +member-list
      .mockResolvedValueOnce({
        items: [{ role_id: "r_admin", code: "sys_admin" }],
      }) // +role-list
      .mockResolvedValueOnce({
        items: [{ member_type: "user", id: "ou_admin_1" }],
      }); // +role-member-list

    const audit = await auditFourPermissions("app_17jnvu22b33", {
      runCli: cli,
      isLiveApp: true,
    });
    expect(audit.passed).toBe(false);
    expect(
      audit.findings.some(
        (f) => f.severity === "critical" && f.layer === "access_scope",
      ),
    ).toBe(true);
  });

  it("flags specific scope with <= 1 target on live apps", async () => {
    const cli = vi
      .fn()
      .mockResolvedValueOnce({
        scope: "specific",
        targets: [{ type: "user", id: "ou_creator" }],
      })
      .mockResolvedValueOnce({ items: [{ member_type: "user", id: "ou_1" }] })
      .mockResolvedValueOnce({
        items: [{ role_id: "r_admin", code: "sys_admin" }],
      })
      .mockResolvedValueOnce({
        items: [{ member_type: "user", id: "ou_admin_1" }],
      });

    const audit = await auditFourPermissions("app_17jnvu22b33", {
      runCli: cli,
      isLiveApp: true,
    });
    expect(audit.passed).toBe(false);
    expect(audit.findings.some((f) => f.layer === "access_scope")).toBe(true);
  });

  it("passes when scope is tenant, sys_admin has user members, and core roles are populated", async () => {
    const cli = vi
      .fn()
      .mockResolvedValueOnce({ scope: "tenant" })
      .mockResolvedValueOnce({ items: [{ member_type: "user", id: "ou_dev_1" }] })
      .mockResolvedValueOnce({
        items: [
          { role_id: "r_admin", code: "sys_admin" },
          { role_id: "r_emp", code: "employee" },
        ],
      })
      .mockResolvedValueOnce({
        items: [{ member_type: "user", id: "ou_admin_1" }],
      })
      .mockResolvedValueOnce({
        items: [{ member_type: "department", id: "od_all" }],
      });

    const audit = await auditFourPermissions("app_17jnvu22b33", {
      runCli: cli,
      isLiveApp: true,
      coreRoles: ["sys_admin", "employee"],
    });
    expect(audit.passed).toBe(true);
    expect(audit.findings).toEqual([]);
  });
});

describe("runPilotPreflight (P1-P4)", () => {
  it("reports all P1-P4 checks passing when prerequisites are met", async () => {
    const runCli = vi.fn(async (args: string[]) => {
      if (args[0] === "auth" && args[1] === "status") {
        return {
          identities: {
            user: {
              tokenStatus: "valid",
              refreshExpiresAt: "2027-01-01T00:00:00Z",
            },
          },
        };
      }
      if (args.includes("+db-env-list")) {
        return { items: [{ name: "dev" }, { name: "online" }] };
      }
      if (args.includes("+access-scope-get")) {
        return { scope: "tenant" };
      }
      if (args.includes("+member-list")) {
        return { items: [{ member_type: "user", id: "ou_dev_1" }] };
      }
      if (args.includes("+role-list")) {
        return { items: [{ role_id: "r_admin", code: "sys_admin" }] };
      }
      if (args.includes("+role-member-list")) {
        return { items: [{ member_type: "user", id: "ou_admin_1" }] };
      }
      throw new Error(`Unexpected CLI call: ${args.join(" ")}`);
    });

    const result = await runPilotPreflight({
      appId: "app_17jnvu22b33",
      runCli,
      checkSpecBaseline: async () => ({ ok: true, detail: "docs/spec.md present" }),
      checkPrepareDevEnv: async () => ({
        ok: true,
        detail: "prepare-dev-env fail-closed verified",
      }),
    });

    expect(result.passed).toBe(true);
    expect(result.checks.P1.passed).toBe(true);
    expect(result.checks.P2.passed).toBe(true);
    expect(result.checks.P3.passed).toBe(true);
    expect(result.checks.P4.passed).toBe(true);
  });

  it("reports missing prerequisites when auth refreshExpiresAt, spec, or dev/online DB env is missing", async () => {
    const runCli = vi.fn(async (args: string[]) => {
      if (args[0] === "auth" && args[1] === "status") {
        return {
          identities: {
            user: {
              tokenStatus: "valid",
              // missing refreshExpiresAt
            },
          },
        };
      }
      if (args.includes("+db-env-list")) {
        return { items: [{ name: "online" }] }; // missing dev
      }
      if (args.includes("+access-scope-get")) {
        return { scope: "creator" };
      }
      if (args.includes("+member-list")) {
        return { items: [] };
      }
      if (args.includes("+role-list")) {
        return { items: [{ role_id: "r_admin", code: "sys_admin" }] };
      }
      if (args.includes("+role-member-list")) {
        return { items: [{ member_type: "chat", id: "oc_bad" }] };
      }
      throw new Error(`Unexpected CLI call: ${args.join(" ")}`);
    });

    const result = await runPilotPreflight({
      appId: "app_17jnvu22b33",
      runCli,
      checkSpecBaseline: async () => ({
        ok: false,
        detail: "docs/spec.md not found",
      }),
      checkPrepareDevEnv: async () => ({
        ok: false,
        detail: "prepare-dev-env script not found",
      }),
    });

    expect(result.passed).toBe(false);
    expect(result.checks.P1.passed).toBe(false);
    expect(result.checks.P2.passed).toBe(false);
    expect(result.checks.P3.passed).toBe(false);
    expect(result.checks.P4.passed).toBe(false);
    expect(result.missingPrerequisites.length).toBeGreaterThanOrEqual(4);
  });
});
