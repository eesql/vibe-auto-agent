import { describe, expect, it, vi } from "vitest";
import {
  CANARY_WINDOWS_MINUTES,
  runCanaryCheck,
} from "../../src/spark/canary-watch.js";
import { buildCanaryAlertCard } from "../../src/feishu/cards.js";
import { HONEST_ROLLBACK_SCOPE_LABEL } from "../../src/spark/rollback.js";

describe("Post-Release Canary Watchdog (V1 read-only)", () => {
  it("reports healthy when metrics and error logs stay below thresholds using only read-only CLI calls", async () => {
    const runCli = vi.fn().mockImplementation(async (args: string[]) => {
      if (args.includes("+metric-list")) {
        return { ok: true, data: { error_rate: 0.01 } };
      }
      if (args.includes("+log-list")) {
        return { ok: true, data: { logs: [{ level: "error", message: "minor timeout" }] } };
      }
      throw new Error(`Unexpected CLI args: ${args.join(" ")}`);
    });

    const report = await runCanaryCheck(
      {
        appId: "app_17hdrw4phtb",
        releaseId: "rel_123",
        windowMinutes: 5,
      },
      { runCli },
    );

    expect(CANARY_WINDOWS_MINUTES).toEqual([5, 15, 30]);
    expect(report.status).toBe("healthy");
    expect(report.errorLogCount).toBe(1);
    expect(report.errorRate).toBe(0.01);
    expect(report.breachedThresholds).toEqual([]);

    expect(runCli).toHaveBeenCalledTimes(2);
    expect(runCli.mock.calls[0][0]).toEqual([
      "apps",
      "+metric-list",
      "--app-id",
      "app_17hdrw4phtb",
      "--environment",
      "online",
    ]);
    expect(runCli.mock.calls[1][0]).toEqual([
      "apps",
      "+log-list",
      "--app-id",
      "app_17hdrw4phtb",
      "--environment",
      "online",
      "--level",
      "error",
    ]);
  });

  it("raises alert when error logs or error rate exceed thresholds without invoking any write CLI", async () => {
    const runCli = vi.fn().mockImplementation(async (args: string[]) => {
      if (args.includes("+metric-list")) {
        return { ok: true, data: { error_rate: 0.12 } };
      }
      if (args.includes("+log-list")) {
        return {
          ok: true,
          data: {
            logs: Array.from({ length: 6 }, (_, i) => ({
              level: "error",
              message: `err_${i} api_key=sk-secret999`,
            })),
          },
        };
      }
      throw new Error(`Unexpected write command: ${args.join(" ")}`);
    });

    const report = await runCanaryCheck(
      {
        appId: "app_17hdrw4phtb",
        releaseId: "rel_124",
        windowMinutes: 15,
        maxErrorLogs: 5,
        maxErrorRate: 0.05,
      },
      { runCli },
    );

    expect(report.status).toBe("alert");
    expect(report.errorLogCount).toBe(6);
    expect(report.errorRate).toBe(0.12);
    expect(report.breachedThresholds.length).toBe(2);
    expect(report.sampleErrorMessages.join(" ")).not.toContain("sk-secret999");

    const card = buildCanaryAlertCard({
      taskId: "t_canary_1",
      appId: "app_17hdrw4phtb",
      appName: "ip-mgmt-platform",
      failedReleaseId: "rel_124",
      lastGoodReleaseId: "rel_120",
      lastGoodCommitId: "abc123def",
      intentHash: "hash_rollback_01",
      issuedAtMs: 1_700_000_000_000,
      report,
    });

    expect(card.header.template).toBe("red");
    const serialized = JSON.stringify(card);
    expect(serialized).toContain(HONEST_ROLLBACK_SCOPE_LABEL.note);
    expect(serialized).toContain("abc123def");
    expect(serialized).toContain("hash_rollback_01");
    expect(serialized).toContain("rollback_approve");
  });
});
