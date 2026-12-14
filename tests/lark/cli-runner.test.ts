import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import {
  runLarkCli,
  ConfirmationRequiredError,
  LarkCliError,
} from "../../src/lark/cli-runner.js";

const fixtures = JSON.parse(
  readFileSync(
    new URL("../../docs/research/_raw/lark-cli-v1.0.100-envelopes.json", import.meta.url),
    "utf8",
  ),
);

describe("runLarkCli", () => {
  it("injects notifier-suppress env vars and parses top-level envelope.ok === true for apps", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: fixtures.apps_success_envelope.exit_code,
      stdout: JSON.stringify(fixtures.apps_success_envelope.stdout),
      stderr: "",
    });

    const res = await runLarkCli<{
      has_more: boolean;
      items: Array<{ app_id: string; app_type: string; status: string }>;
    }>(["apps", "+list", "--page-size", "1"], {
      identity: "user",
      execFn,
    });

    expect(res.has_more).toBe(true);
    expect(res.items[0]?.app_id).toBe("app_redacted001");
    const [cmd, args, env] = execFn.mock.calls[0];
    expect(cmd).toBe("lark-cli");
    expect(args).toContain("--as");
    expect(args).toContain("user");
    expect(args).toContain("--json");
    expect(env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER).toBe("1");
    expect(env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER).toBe("1");
  });

  it("treats top-level ok !== true as failure even when exit code is 0", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: false,
        error: { message: "denied", hint: "run with --yes" },
      }),
      stderr: "",
    });

    await expect(
      runLarkCli(["apps", "+list"], { identity: "user", execFn }),
    ).rejects.toThrow(LarkCliError);
    expect(execFn).toHaveBeenCalledTimes(1);
  });

  it("surfaces Exit Code 10 as ConfirmationRequiredError without retrying --yes or dispatching hint", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: fixtures.apps_exit_10_confirmation_contract.exit_code,
      stdout: JSON.stringify(fixtures.apps_exit_10_confirmation_contract.stdout),
      stderr: "",
    });

    const promise = runLarkCli(["apps", "+db-env-migrate"], {
      identity: "user",
      execFn,
    });
    await expect(promise).rejects.toThrow(ConfirmationRequiredError);
    await expect(promise).rejects.toMatchObject({
      command: "apps +db-env-migrate",
      impactSummary: "confirm high-risk operation",
    });
    expect(execFn).toHaveBeenCalledTimes(1);
  });

  it("handles Exit Code 10 with message in stderr and no hint dispatch", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: 10,
      stdout: "",
      stderr: "Confirmation required: pass --yes to delete app",
    });

    const promise = runLarkCli(["apps", "+delete", "--app-id", "app_1"], {
      identity: "user",
      execFn,
    });
    await expect(promise).rejects.toThrow(ConfirmationRequiredError);
    await expect(promise).rejects.toMatchObject({
      impactSummary: "Confirmation required: pass --yes to delete app",
    });
    expect(execFn).toHaveBeenCalledTimes(1);
  });

  it("rejects missing data in apps ok:true envelope", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, identity: "user" }),
      stderr: "",
    });

    await expect(
      runLarkCli(["apps", "+get", "--app-id", "app_1"], {
        identity: "user",
        execFn,
      }),
    ).rejects.toThrow(LarkCliError);
  });

  it("rejects malformed JSON output", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: "{not valid json",
      stderr: "",
    });

    await expect(
      runLarkCli(["apps", "+list"], { identity: "user", execFn }),
    ).rejects.toThrow(LarkCliError);
  });

  it("rejects nonzero exit codes using v1.0.100 failure envelope without executing hint", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: fixtures.apps_failure_envelope_contract.exit_code,
      stdout: JSON.stringify(fixtures.apps_failure_envelope_contract.stdout),
      stderr: "",
    });

    const promise = runLarkCli(["apps", "+list"], {
      identity: "user",
      execFn,
    });
    await expect(promise).rejects.toThrow(LarkCliError);
    await expect(promise).rejects.toMatchObject({
      exitCode: 1,
      code: "permission_denied",
      rawMessage: "denied",
    });
    expect(execFn).toHaveBeenCalledTimes(1);
  });

  it("routes auth status separately without --as and parses direct JSON without ok/data wrapper", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: fixtures.auth_status_envelope.exit_code,
      stdout: JSON.stringify(fixtures.auth_status_envelope.stdout),
      stderr: "",
    });

    const res = await runLarkCli<{
      identities: { user: { tokenStatus: string; openId: string } };
    }>(["auth", "status"], {
      identity: "user",
      execFn,
    });

    expect(res.identities.user.tokenStatus).toBe("valid");
    expect(res.identities.user.openId).toBe("ou_redacted");
    const [, args] = execFn.mock.calls[0];
    expect(args).not.toContain("--as");
    expect(args).toContain("--json");
  });

  it("routes auth qrcode separately without --json", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: "Scan QR code: https://example.com/qr",
      stderr: "",
    });

    const res = await runLarkCli<string>(["auth", "qrcode"], {
      identity: "user",
      execFn,
    });

    expect(res).toContain("Scan QR code");
    const [, args] = execFn.mock.calls[0];
    expect(args).not.toContain("--json");
  });
});
