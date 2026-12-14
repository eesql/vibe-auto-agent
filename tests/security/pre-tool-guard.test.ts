import { describe, it, expect } from "vitest";
import {
  NON_WAIVABLE_COMMANDS,
  validateCommandExecution,
  type ApprovalToken,
} from "../../src/security/pre-tool-guard.js";
import { redactSecrets } from "../../src/security/secret-redactor.js";

const validG4Token: ApprovalToken = {
  tokenId: "tok_1",
  taskId: "t_1",
  gate: "G4",
  approverOpenId: "ou_eric",
  commitId: "abc1234",
  expiresAtMs: 2_000_000,
};

const validSingleHighRiskToken: ApprovalToken = {
  tokenId: "tok_shr_1",
  taskId: "t_1",
  gate: "SINGLE_HIGH_RISK",
  approverOpenId: "ou_eric",
  expiresAtMs: 2_000_000,
};

describe("validateCommandExecution", () => {
  it("exposes NON_WAIVABLE_COMMANDS", () => {
    expect(NON_WAIVABLE_COMMANDS).toEqual([
      "+delete",
      "+cache-clear",
      "+db-recovery-apply",
    ]);
  });

  it("rejects +db-execute missing --environment", () => {
    const res = validateCommandExecution({
      actorProfile: "release_adapter",
      command: "lark-cli",
      args: ["apps", "+db-execute", "--app-id", "app_1", "--file", "a.sql"],
      ericOpenId: "ou_eric",
    });
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.code).toBe("MISSING_ENVIRONMENT");
  });

  it("blocks --yes inside coding harness profile unconditionally", () => {
    const res = validateCommandExecution(
      {
        actorProfile: "local_dev_no_prod_cli",
        command: "lark-cli",
        args: ["apps", "+db-execute", "--environment", "dev", "--yes"],
        ericOpenId: "ou_eric",
        approvalToken: validG4Token,
      },
      1_000_000,
    );
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.code).toBe("HARNESS_FORBIDDEN_YES");
  });

  it("rejects expired or commit-mismatched G4 approval tokens on +release-create", () => {
    const expired = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: ["apps", "+release-create", "--app-id", "app_1", "--branch", "sprint/default"],
        currentCommitId: "abc1234",
        ericOpenId: "ou_eric",
        approvalToken: validG4Token,
      },
      2_000_001,
    );
    expect(expired.allowed).toBe(false);

    const mismatched = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: ["apps", "+release-create", "--app-id", "app_1", "--branch", "sprint/default"],
        currentCommitId: "def9999",
        ericOpenId: "ou_eric",
        approvalToken: validG4Token,
      },
      1_000_000,
    );
    expect(mismatched.allowed).toBe(false);
  });

  it("blocks git push --force and -f", () => {
    expect(
      validateCommandExecution(
        {
          actorProfile: "release_adapter",
          command: "git",
          args: ["push", "--force", "miaoda", "sprint/default"],
          ericOpenId: "ou_eric",
          approvalToken: validG4Token,
        },
        1_000_000,
      ).allowed,
    ).toBe(false);

    expect(
      validateCommandExecution(
        {
          actorProfile: "release_adapter",
          command: "git",
          args: ["push", "-f", "origin", "main"],
          ericOpenId: "ou_eric",
        },
        1_000_000,
      ).allowed,
    ).toBe(false);
  });

  it("requires SINGLE_HIGH_RISK token for non-waivable commands like +delete and +role-member-remove --all", () => {
    const res = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: ["apps", "+delete", "--app-id", "app_1", "--yes"],
        ericOpenId: "ou_eric",
        approvalToken: validG4Token,
      },
      1_000_000,
    );
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.code).toBe("NON_WAIVABLE_REQUIRES_SINGLE_CONFIRM");

    const roleRemoveAll = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: ["apps", "+role-member-remove", "--app-id", "app_1", "--all"],
        ericOpenId: "ou_eric",
        approvalToken: validG4Token,
      },
      1_000_000,
    );
    expect(roleRemoveAll.allowed).toBe(false);
    if (!roleRemoveAll.allowed) {
      expect(roleRemoveAll.code).toBe("NON_WAIVABLE_REQUIRES_SINGLE_CONFIRM");
    }
  });

  describe("table-test +db-execute and +cache-clear environment targets", () => {
    const envCases: Array<{
      name: string;
      cmd: "+db-execute" | "+cache-clear";
      envArgs: string[];
      approvalToken?: ApprovalToken;
      expectedAllowed: boolean;
      expectedCode?: string;
    }> = [
      {
        name: "+db-execute omitted --environment",
        cmd: "+db-execute",
        envArgs: [],
        expectedAllowed: false,
        expectedCode: "MISSING_ENVIRONMENT",
      },
      {
        name: "+db-execute duplicate --environment",
        cmd: "+db-execute",
        envArgs: ["--environment", "dev", "--environment", "online"],
        approvalToken: validG4Token,
        expectedAllowed: false,
        expectedCode: "DUPLICATE_ENVIRONMENT",
      },
      {
        name: "+db-execute invalid --environment",
        cmd: "+db-execute",
        envArgs: ["--environment", "staging"],
        expectedAllowed: false,
        expectedCode: "INVALID_ENVIRONMENT",
      },
      {
        name: "+db-execute unauthorized online target (no token)",
        cmd: "+db-execute",
        envArgs: ["--environment", "online"],
        expectedAllowed: false,
        expectedCode: "UNAUTHORIZED_ONLINE_TARGET",
      },
      {
        name: "+db-execute unauthorized online target (wrong approver)",
        cmd: "+db-execute",
        envArgs: ["--environment", "online"],
        approvalToken: { ...validG4Token, approverOpenId: "ou_other" },
        expectedAllowed: false,
        expectedCode: "UNAUTHORIZED_APPROVER",
      },
      {
        name: "+db-execute valid dev target",
        cmd: "+db-execute",
        envArgs: ["--environment", "dev"],
        expectedAllowed: true,
      },
      {
        name: "+db-execute authorized online target with G4 token",
        cmd: "+db-execute",
        envArgs: ["--environment", "online"],
        approvalToken: validG4Token,
        expectedAllowed: true,
      },
      {
        name: "+cache-clear omitted --environment",
        cmd: "+cache-clear",
        envArgs: [],
        approvalToken: validSingleHighRiskToken,
        expectedAllowed: false,
        expectedCode: "MISSING_ENVIRONMENT",
      },
      {
        name: "+cache-clear duplicate --environment",
        cmd: "+cache-clear",
        envArgs: ["--environment", "dev", "--environment=dev"],
        approvalToken: validSingleHighRiskToken,
        expectedAllowed: false,
        expectedCode: "DUPLICATE_ENVIRONMENT",
      },
      {
        name: "+cache-clear invalid --environment",
        cmd: "+cache-clear",
        envArgs: ["--environment", "prod"],
        approvalToken: validSingleHighRiskToken,
        expectedAllowed: false,
        expectedCode: "INVALID_ENVIRONMENT",
      },
      {
        name: "+cache-clear unauthorized online target (G4 token instead of SINGLE_HIGH_RISK)",
        cmd: "+cache-clear",
        envArgs: ["--environment", "online"],
        approvalToken: validG4Token,
        expectedAllowed: false,
        expectedCode: "NON_WAIVABLE_REQUIRES_SINGLE_CONFIRM",
      },
      {
        name: "+cache-clear unauthorized online target (wrong approver)",
        cmd: "+cache-clear",
        envArgs: ["--environment", "online"],
        approvalToken: { ...validSingleHighRiskToken, approverOpenId: "ou_other" },
        expectedAllowed: false,
        expectedCode: "UNAUTHORIZED_APPROVER",
      },
      {
        name: "+cache-clear authorized online target with SINGLE_HIGH_RISK token",
        cmd: "+cache-clear",
        envArgs: ["--environment", "online"],
        approvalToken: validSingleHighRiskToken,
        expectedAllowed: true,
      },
    ];

    it.each(envCases)("$name", ({ cmd, envArgs, approvalToken, expectedAllowed, expectedCode }) => {
      const res = validateCommandExecution(
        {
          actorProfile: "release_adapter",
          command: "lark-cli",
          args: ["apps", cmd, "--app-id", "app_1", ...envArgs],
          ericOpenId: "ou_eric",
          currentCommitId: "abc1234",
          approvalToken,
        },
        1_000_000,
      );
      expect(res.allowed).toBe(expectedAllowed);
      if (!res.allowed && expectedCode) {
        expect(res.code).toBe(expectedCode);
      }
    });
  });

  it("rejects +html-publish unconditionally", () => {
    const res = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: ["apps", "+html-publish", "--app-id", "app_1"],
        ericOpenId: "ou_eric",
        currentCommitId: "abc1234",
        approvalToken: validG4Token,
      },
      1_000_000,
    );
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.code).toBe("FORBIDDEN_HTML_PUBLISH");
  });

  it("rejects unauthorized +role-member-add before dispatch", () => {
    const noToken = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: ["apps", "+role-member-add", "--app-id", "app_1", "--member", "ou_someone"],
        ericOpenId: "ou_eric",
      },
      1_000_000,
    );
    expect(noToken.allowed).toBe(false);

    const wrongApprover = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: ["apps", "+role-member-add", "--app-id", "app_1", "--member", "ou_someone"],
        ericOpenId: "ou_eric",
        approvalToken: { ...validSingleHighRiskToken, approverOpenId: "ou_intruder" },
      },
      1_000_000,
    );
    expect(wrongApprover.allowed).toBe(false);
    if (!wrongApprover.allowed) expect(wrongApprover.code).toBe("UNAUTHORIZED_APPROVER");
  });

  it("rejects reused single-operation approvals before dispatch", () => {
    const res = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: ["apps", "+delete", "--app-id", "app_1"],
        ericOpenId: "ou_eric",
        approvalToken: { ...validSingleHighRiskToken, consumedAtMs: 900_000 },
      },
      1_000_000,
    );
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.code).toBe("REUSED_APPROVAL_TOKEN");
  });

  it("allows only approved fixed-direction +db-env-migrate without an environment flag", () => {
    const withEnv = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: ["apps", "+db-env-migrate", "--app-id", "app_1", "--environment", "online"],
        ericOpenId: "ou_eric",
        currentCommitId: "abc1234",
        approvalToken: validG4Token,
      },
      1_000_000,
    );
    expect(withEnv.allowed).toBe(false);
    if (!withEnv.allowed) expect(withEnv.code).toBe("FORBIDDEN_ENVIRONMENT_FLAG");

    const unapproved = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: ["apps", "+db-env-migrate", "--app-id", "app_1"],
        ericOpenId: "ou_eric",
      },
      1_000_000,
    );
    expect(unapproved.allowed).toBe(false);

    const approved = validateCommandExecution(
      {
        actorProfile: "release_adapter",
        command: "lark-cli",
        args: ["apps", "+db-env-migrate", "--app-id", "app_1"],
        ericOpenId: "ou_eric",
        currentCommitId: "abc1234",
        approvalToken: validG4Token,
      },
      1_000_000,
    );
    expect(approved).toEqual({ allowed: true });
  });

  it("blocks coding harness and read_only profiles from prod commands and unknown writes", () => {
    const pushMiaoda = validateCommandExecution({
      actorProfile: "local_dev_no_prod_cli",
      command: "git",
      args: ["push", "miaoda", "main:sprint/default"],
      ericOpenId: "ou_eric",
    });
    expect(pushMiaoda.allowed).toBe(false);
    if (!pushMiaoda.allowed) expect(pushMiaoda.code).toBe("HARNESS_FORBIDDEN_PROD_COMMAND");

    const unknownWrite = validateCommandExecution({
      actorProfile: "release_adapter",
      command: "lark-cli",
      args: ["apps", "+custom-dangerous-write", "--app-id", "app_1"],
      ericOpenId: "ou_eric",
      approvalToken: validG4Token,
    });
    expect(unknownWrite.allowed).toBe(false);
    if (!unknownWrite.allowed) expect(unknownWrite.code).toBe("UNKNOWN_WRITE_COMMAND");
  });
});

describe("redactSecrets", () => {
  it("masks Feishu app secrets, bearer tokens, api_key, and u-/t- access tokens", () => {
    const out = redactSecrets(
      "FEISHU_APP_SECRET=sec_1234567890abcd api_key=ak_live_987654321 Bearer u-abcdef1234567890 token=t-xyz9876543210",
    );
    expect(out).not.toContain("sec_1234567890abcd");
    expect(out).not.toContain("ak_live_987654321");
    expect(out).not.toContain("u-abcdef1234567890");
    expect(out).not.toContain("t-xyz9876543210");
    expect(out).toContain("[REDACTED]");
  });
});
