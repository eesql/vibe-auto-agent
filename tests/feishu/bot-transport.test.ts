import { describe, it, expect, vi } from "vitest";
import { buildHitlCard } from "../../src/feishu/cards.js";
import {
  sendHitlCard,
  parseCardActionEvent,
  parseUserMessageEvent,
  consumeNextCardAction,
  consumeNextUserMessage,
  updateCardAfterAction,
} from "../../src/feishu/bot-transport.js";

describe("Feishu Bot Transport", () => {
  it("sends interactive card JSON without internal summaryText via --as bot", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        identity: "bot",
        data: { message_id: "om_card_1", chat_id: "oc_dm_1" },
      }),
      stderr: "",
    });

    const card = buildHitlCard("G1", {
      taskId: "t_live_1",
      appName: "ip-mgmt-platform",
      summary: "确认轻型需求规格",
    });

    const res = await sendHitlCard(
      { userId: "ou_eric", idempotencyKey: "idem_1" },
      card,
      { execFn },
    );

    expect(res.messageId).toBe("om_card_1");
    const [cmd, args] = execFn.mock.calls[0];
    expect(cmd).toBe("lark-cli");
    expect(args).toContain("--as");
    expect(args).toContain("bot");
    expect(args).toContain("--user-id");
    expect(args).toContain("ou_eric");
    expect(args).toContain("--msg-type");
    expect(args).toContain("interactive");

    const contentIdx = args.indexOf("--content");
    const wire = JSON.parse(args[contentIdx + 1]) as Record<string, unknown>;
    expect(wire.summaryText).toBeUndefined();
    expect(wire.header).toBeDefined();
    expect(wire.elements).toBeDefined();
  });

  it("parses card.action.trigger NDJSON event", async () => {
    const line = JSON.stringify({
      event: {
        operator: { open_id: "ou_eric" },
        token: "c-token-123",
        action: { value: { taskId: "t_live_1", gate: "G1", decision: "approve" } },
        context: { open_message_id: "om_card_1", open_chat_id: "oc_dm_1" },
      },
    });

    const parsed = await consumeNextCardAction({
      runEventStream: async () => [line],
    });
    expect(parsed.actorOpenId).toBe("ou_eric");
    expect(parsed.cardToken).toBe("c-token-123");
    expect(parsed.actionValue).toEqual({
      taskId: "t_live_1",
      gate: "G1",
      decision: "approve",
    });

    // Also test direct parser with flat payload and lark-cli v1.0.100 flattened card.action.trigger shape
    expect(parseCardActionEvent({ operator: { open_id: "ou_2" }, action: { value: { ok: 1 } } }).actorOpenId).toBe("ou_2");

    const v100Flat = parseCardActionEvent({
      type: "card.action.trigger",
      operator_id: "ou_5bafdbec66bc207ed4c2bbbf5eecc67f",
      message_id: "om_123",
      chat_id: "oc_456",
      token: "c-flat-token",
      action_value: JSON.stringify({ action: "approve", gate: "G4", taskId: "t_live_001" }),
    });
    expect(v100Flat.actorOpenId).toBe("ou_5bafdbec66bc207ed4c2bbbf5eecc67f");
    expect(v100Flat.messageId).toBe("om_123");
    expect(v100Flat.chatId).toBe("oc_456");
    expect(v100Flat.cardToken).toBe("c-flat-token");
    expect(v100Flat.actionValue).toEqual({ action: "approve", gate: "G4", taskId: "t_live_001" });
  });

  it("updates interactive card UI after click and strips action buttons", async () => {
    const execFn = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, identity: "bot", data: {} }),
      stderr: "",
    });
    const card = buildHitlCard("G1", {
      taskId: "t_live_001",
      appName: "ip-mgmt-platform",
      summary: "确认轻型需求规格",
    });

    await updateCardAfterAction("c-token-123", card, "✅ 已由 孙自立 确认通过", { execFn });

    const [, args] = execFn.mock.calls[0];
    expect(args).toContain("api");
    expect(args).toContain("POST");
    expect(args).toContain("/open-apis/interactive/v1/card/update");
    const dataIdx = args.indexOf("--data");
    const payload = JSON.parse(args[dataIdx + 1]) as {
      token: string;
      card: { elements: Array<Record<string, unknown>> };
    };
    expect(payload.token).toBe("c-token-123");
    expect(payload.card.elements.some((el) => el.tag === "action")).toBe(false);
    expect(JSON.stringify(payload.card.elements)).toContain("✅ 已由 孙自立 确认通过");
  });

  it("parses im.message.receive_v1 NDJSON event", async () => {
    const line = JSON.stringify({
      event: {
        sender: { sender_id: { open_id: "ou_eric" } },
        message: {
          chat_id: "oc_dm_1",
          message_id: "om_msg_1",
          message_type: "text",
          content: JSON.stringify({ text: "把 /proposals 空状态改成中文提示" }),
        },
      },
    });

    const msg = await consumeNextUserMessage({
      runEventStream: async () => [line],
    });
    expect(msg.senderOpenId).toBe("ou_eric");
    expect(msg.chatId).toBe("oc_dm_1");
    expect(msg.text).toBe("把 /proposals 空状态改成中文提示");
    expect(parseUserMessageEvent({ message: { content: "plain" } }).text).toBe("plain");
  });
});
