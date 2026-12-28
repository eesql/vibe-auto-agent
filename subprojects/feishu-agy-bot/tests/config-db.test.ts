import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertAllowlistConfigured,
  loadBotConfig,
  loadProjectsRegistry,
} from "../src/config.js";
import { BotStore } from "../src/db.js";

describe("Config & SQLite Store", () => {
  it("fails closed when both ALLOWED_USER_IDS and ALLOWED_CHAT_IDS are empty", () => {
    const cfg = loadBotConfig({});
    expect(() => assertAllowlistConfigured(cfg)).toThrow(/allowlist/i);
  });

  it("validates local repoDir existence and allows remote project without repoDir", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feishu-agy-cfg-"));
    const repoDir = path.join(dir, "repo");
    fs.mkdirSync(repoDir);
    const cfgPath = path.join(dir, "projects.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        defaultProject: "local-app",
        chatBindings: { oc_grp1: "local-app" },
        projects: {
          "local-app": { name: "Local App", executionTarget: "local", repoDir },
          "cloud-app": {
            name: "Cloud App",
            executionTarget: "remote",
            remoteProjectId: "proj-1",
          },
        },
      }),
    );
    const reg = loadProjectsRegistry(cfgPath, { checkLocalPaths: true });
    expect(reg.projects["local-app"].specOutputDir).toBe("docs/superpowers/specs");
    expect(reg.projects["local-app"].baseBranch).toBe("main");
    expect(reg.projects["local-app"].verifyCommands).toEqual([]);
    expect(reg.projects["cloud-app"].repoDir).toBeUndefined();
    expect(() =>
      loadProjectsRegistry(
        (() => {
          const badPath = path.join(dir, "bad.json");
          fs.writeFileSync(
            badPath,
            JSON.stringify({
              projects: {
                missing: {
                  name: "Missing",
                  executionTarget: "local",
                  repoDir: path.join(dir, "does-not-exist"),
                },
              },
            }),
          );
          return badPath;
        })(),
        { checkLocalPaths: true },
      ),
    ).toThrow(/repoDir/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("persists sessions, turns, and idempotent processed_events in SQLite WAL", () => {
    const store = new BotStore(":memory:");
    expect(store.claimEvent("msg:om_1", "im.message.receive_v1")).toEqual({
      duplicate: false,
    });
    expect(store.claimEvent("msg:om_1", "im.message.receive_v1")).toEqual({
      duplicate: true,
    });

    const created = store.createSession({
      rootMessageId: "om_root_1",
      chatId: "oc_1",
      chatType: "p2p",
      creatorOpenId: "ou_eric",
      projectSlug: "local-app",
      executionTarget: "local",
      status: "EVALUATING",
    });
    expect(store.findSessionByRootMessage("om_root_1")?.sessionId).toBe(
      created.sessionId,
    );

    store.updateSession(created.sessionId, {
      agyConversationId: "conv-123",
      latestSpecMarkdown: "# Spec",
      activeCardMessageId: "om_card_1",
      worktreePath: "/tmp/wt-1",
      branchName: "bot/demo-1234",
      prUrl: "https://github.com/org/repo/pull/1",
      status: "PR_CREATED",
    });
    const updated = store.findSessionByMessageId("om_card_1");
    expect(updated?.agyConversationId).toBe("conv-123");
    expect(updated?.worktreePath).toBe("/tmp/wt-1");
    expect(updated?.branchName).toBe("bot/demo-1234");
    expect(updated?.prUrl).toBe("https://github.com/org/repo/pull/1");

    store.appendTurn({
      sessionId: created.sessionId,
      triggerMessageId: "om_root_1",
      role: "user",
      promptOrResponse: "Add dark mode",
      durationMs: 0,
      createdAtMs: 1000,
    });
    expect(store.listTurns(created.sessionId)).toHaveLength(1);
    store.close();
  });
});
