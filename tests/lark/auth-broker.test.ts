import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { LedgerStore } from "../../src/ledger/state-machine.js";
import type { ExecFn } from "../../src/lark/cli-runner.js";
import {
  checkUserAuth,
  startSplitFlowAuth,
  completeSplitFlowAuth,
} from "../../src/lark/auth-broker.js";

const fixtures = JSON.parse(
  readFileSync(
    new URL("../../docs/research/_raw/lark-cli-v1.0.100-envelopes.json", import.meta.url),
    "utf8",
  ),
);

describe("AuthBroker", () => {
  it("parses auth status --json for identities.user.tokenStatus === 'valid' with refreshExpiresAt and offline_access without passing --as", async () => {
    const execFn = vi.fn<ExecFn>().mockResolvedValue({
      exitCode: fixtures.auth_status_envelope.exit_code,
      stdout: JSON.stringify(fixtures.auth_status_envelope.stdout),
      stderr: "",
    });

    const res = await checkUserAuth({ execFn });
    expect(res).toEqual({ ready: true, refreshTokenIssued: true });

    expect(execFn).toHaveBeenCalledTimes(1);
    const [cmd, args, env] = execFn.mock.calls[0];
    expect(cmd).toBe("lark-cli");
    expect(args).toEqual(["auth", "status", "--json"]);
    expect(args).not.toContain("--as");
    expect(env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER).toBe("1");
    expect(env.LARKSUITE_CLI_NO_SKILLS_NOTIFIER).toBe("1");
  });

  it("reports refreshTokenIssued=false when refreshExpiresAt or offline_access is missing", async () => {
    const baseUser = fixtures.auth_status_envelope.stdout.identities.user;
    const execFn = vi
      .fn<ExecFn>()
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          ...fixtures.auth_status_envelope.stdout,
          identities: {
            ...fixtures.auth_status_envelope.stdout.identities,
            user: {
              ...baseUser,
              scope: "spark:app:read spark:app:write",
            },
          },
        }),
        stderr: "",
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          ...fixtures.auth_status_envelope.stdout,
          identities: {
            ...fixtures.auth_status_envelope.stdout.identities,
            user: {
              tokenStatus: "valid",
              scope: "spark:app:read offline_access",
            },
          },
        }),
        stderr: "",
      });

    expect(await checkUserAuth({ execFn })).toEqual({
      ready: true,
      refreshTokenIssued: false,
    });
    expect(await checkUserAuth({ execFn })).toEqual({
      ready: true,
      refreshTokenIssued: false,
    });
  });

  it("reports ready=false when identities.user.tokenStatus is not valid", async () => {
    const execFn = vi.fn<ExecFn>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        identities: {
          user: {
            status: "expired",
            available: false,
            tokenStatus: "expired",
            message: "User token expired",
          },
        },
      }),
      stderr: "",
    });

    const res = await checkUserAuth({ execFn });
    expect(res).toEqual({
      ready: false,
      reason: "User token expired",
    });
  });

  it("runs Split-Flow auth login --no-wait and auth qrcode (without --json) in turn 1, and --device-code in turn 2", async () => {
    const execFn = vi
      .fn<ExecFn>()
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({
          device_code: "dev_99",
          verification_uri_complete: "https://lark.test/qr",
        }),
        stderr: "",
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: "QR written to ./auth-qr.png",
        stderr: "",
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true }),
        stderr: "",
      });

    const step1 = await startSplitFlowAuth("./auth-qr.png", { execFn });
    expect(step1).toEqual({
      deviceCode: "dev_99",
      verificationUri: "https://lark.test/qr",
      qrPath: "./auth-qr.png",
    });

    expect(execFn).toHaveBeenCalledTimes(2);
    expect(execFn.mock.calls[0]?.[1]).toEqual([
      "auth",
      "login",
      "--domain",
      "apps",
      "--no-wait",
      "--json",
    ]);
    const qrArgs = execFn.mock.calls[1]?.[1] ?? [];
    expect(qrArgs).toEqual([
      "auth",
      "qrcode",
      "https://lark.test/qr",
      "--output",
      "./auth-qr.png",
    ]);
    expect(qrArgs).not.toContain("--json");
    expect(qrArgs).not.toContain("--as");

    const step2 = await completeSplitFlowAuth("dev_99", { execFn });
    expect(step2).toEqual({ ok: true });
    expect(execFn).toHaveBeenCalledTimes(3);
    expect(execFn.mock.calls[2]?.[1]).toEqual([
      "auth",
      "login",
      "--device-code",
      "dev_99",
      "--json",
    ]);
  });

  it("preserves WAITING_AUTH resume_state across Split-Flow recovery without resetting to INTAKE", async () => {
    const ledger = new LedgerStore(":memory:");
    try {
      ledger.createTask({
        taskId: "task_auth_1",
        appId: "app_17jnvu22b33",
        title: "Auth recovery test",
        requesterOpenId: "ou_eric",
        nowMs: 1000,
      });
      ledger.transition("task_auth_1", "TRIAGING", { level: "light", nowMs: 1001 });
      ledger.transition("task_auth_1", "SPEC_DRAFTING", { nowMs: 1002 });
      const beforeAuthExpiry = ledger.transition("task_auth_1", "WAIT_SPEC_CONFIRM", {
        specPath: "docs/superpowers/specs/2026-12-14-test-design.md",
        nowMs: 1003,
      });
      expect(beforeAuthExpiry.state).toBe("WAIT_SPEC_CONFIRM");

      const execFn = vi
        .fn<ExecFn>()
        // 1. Mid-step auth check fails
        .mockResolvedValueOnce({
          exitCode: 0,
          stdout: JSON.stringify({
            identities: {
              user: { tokenStatus: "expired", message: "token expired" },
            },
          }),
          stderr: "",
        })
        // 2. Turn 1: auth login --no-wait
        .mockResolvedValueOnce({
          exitCode: 0,
          stdout: JSON.stringify({
            device_code: "dev_resume_1",
            verification_uri_complete: "https://lark.test/qr-resume",
          }),
          stderr: "",
        })
        // 3. Turn 1: auth qrcode
        .mockResolvedValueOnce({
          exitCode: 0,
          stdout: "QR generated",
          stderr: "",
        })
        // 4. Turn 2: auth login --device-code
        .mockResolvedValueOnce({
          exitCode: 0,
          stdout: JSON.stringify({ ok: true }),
          stderr: "",
        })
        // 5. Post-recovery auth status check succeeds
        .mockResolvedValueOnce({
          exitCode: fixtures.auth_status_envelope.exit_code,
          stdout: JSON.stringify(fixtures.auth_status_envelope.stdout),
          stderr: "",
        });

      const initialCheck = await checkUserAuth({ execFn });
      expect(initialCheck.ready).toBe(false);

      const waiting = ledger.transition("task_auth_1", "WAITING_AUTH", { nowMs: 1004 });
      expect(waiting.state).toBe("WAITING_AUTH");
      expect(waiting.resumeState).toBe("WAIT_SPEC_CONFIRM");

      // Turn 1: start Split-Flow QR
      const qr = await startSplitFlowAuth("./tmp-qr.png", { execFn });
      expect(qr.deviceCode).toBe("dev_resume_1");

      // Must never blindly reset to INTAKE while in WAITING_AUTH
      expect(() =>
        ledger.transition("task_auth_1", "INTAKE", { nowMs: 1005 }),
      ).toThrow(/resume_state WAIT_SPEC_CONFIRM/);

      // Turn 2: complete Split-Flow after separate user scan event
      const completed = await completeSplitFlowAuth(qr.deviceCode, { execFn });
      expect(completed.ok).toBe(true);

      const postCheck = await checkUserAuth({ execFn });
      expect(postCheck).toEqual({ ready: true, refreshTokenIssued: true });

      const resumed = ledger.transition(
        "task_auth_1",
        waiting.resumeState!,
        { nowMs: 1006 },
      );
      expect(resumed.state).toBe("WAIT_SPEC_CONFIRM");
      expect(resumed.resumeState).toBeNull();
      expect(resumed.specPath).toBe("docs/superpowers/specs/2026-12-14-test-design.md");
      expect(resumed.level).toBe("light");
    } finally {
      ledger.close();
    }
  });
});
