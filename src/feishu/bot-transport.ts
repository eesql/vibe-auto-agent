import { spawn } from "node:child_process";
import { runLarkCli, type ExecFn } from "../lark/cli-runner.js";
import type { FeishuCardJson } from "./cards.js";

export interface BotTarget {
  userId?: string;
  chatId?: string;
  idempotencyKey?: string;
}

export interface SendCardResult {
  messageId: string;
  chatId?: string;
}

export interface ConsumedCardAction {
  actorOpenId: string;
  actionValue: Record<string, unknown>;
  cardToken?: string;
  messageId?: string;
  chatId?: string;
}

export interface ConsumedUserMessage {
  senderOpenId: string;
  chatId: string;
  messageId: string;
  messageType: string;
  text: string;
  rawEvent: Record<string, unknown>;
}

export type EventStreamRunner = (args: string[]) => Promise<string[]>;

function defaultEventStreamRunner(args: string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn("lark-cli", args, {
      env: {
        ...process.env,
        LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1",
        LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `lark-cli ${args.join(" ")} exited with ${String(code)}: ${stderr.trim() || stdout.trim()}`,
          ),
        );
        return;
      }
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      resolve(lines);
    });
  });
}

function findFirstJsonLine(lines: string[]): Record<string, unknown> {
  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  throw new Error("No JSON event line received from lark-cli event consume");
}

/**
 * Sends a Feishu interactive card via `lark-cli im +messages-send --as bot`.
 */
export async function sendHitlCard(
  target: BotTarget,
  card: FeishuCardJson,
  opts: { execFn?: ExecFn; cwd?: string } = {},
): Promise<SendCardResult> {
  if (!target.userId && !target.chatId) {
    throw new Error("sendHitlCard requires either target.userId or target.chatId");
  }
  if (target.userId && target.chatId) {
    throw new Error("sendHitlCard target.userId and target.chatId are mutually exclusive");
  }

  const wireCard = {
    config: card.config,
    header: card.header,
    elements: card.elements,
  };

  const args = ["im", "+messages-send"];
  if (target.userId) {
    args.push("--user-id", target.userId);
  } else if (target.chatId) {
    args.push("--chat-id", target.chatId);
  }
  args.push("--msg-type", "interactive", "--content", JSON.stringify(wireCard));
  if (target.idempotencyKey) {
    args.push("--idempotency-key", target.idempotencyKey);
  }

  const data = await runLarkCli<{
    message_id?: string;
    chat_id?: string;
  }>(args, {
    identity: "bot",
    cwd: opts.cwd,
    execFn: opts.execFn,
  });

  return {
    messageId: data.message_id ?? "",
    chatId: data.chat_id,
  };
}

/**
 * Sends a plain text message as `--as bot`.
 */
export async function sendBotText(
  target: BotTarget,
  text: string,
  opts: { execFn?: ExecFn; cwd?: string } = {},
): Promise<SendCardResult> {
  if (!target.userId && !target.chatId) {
    throw new Error("sendBotText requires either target.userId or target.chatId");
  }
  const args = ["im", "+messages-send"];
  if (target.userId) {
    args.push("--user-id", target.userId);
  } else if (target.chatId) {
    args.push("--chat-id", target.chatId);
  }
  args.push("--text", text);
  if (target.idempotencyKey) {
    args.push("--idempotency-key", target.idempotencyKey);
  }

  const data = await runLarkCli<{
    message_id?: string;
    chat_id?: string;
  }>(args, {
    identity: "bot",
    cwd: opts.cwd,
    execFn: opts.execFn,
  });

  return {
    messageId: data.message_id ?? "",
    chatId: data.chat_id,
  };
}

/**
 * Updates an existing bot text message via `lark-cli im +messages-edit --as bot`.
 */
export async function editBotMessage(
  messageId: string,
  text: string,
  opts: { execFn?: ExecFn; cwd?: string } = {},
): Promise<void> {
  if (!messageId) {
    throw new Error("editBotMessage requires a non-empty messageId");
  }
  await runLarkCli(
    ["im", "+messages-edit", "--message-id", messageId, "--text", text],
    {
      identity: "bot",
      cwd: opts.cwd,
      execFn: opts.execFn,
    },
  );
}

/**
 * Parses a raw `card.action.trigger` NDJSON event object.
 * Supports both nested (`event.operator.open_id` / `event.action.value`)
 * and flat `lark-cli v1.0.100` (`operator_id` / JSON-string `action_value`) payloads.
 */
export function parseCardActionEvent(
  raw: Record<string, unknown>,
): ConsumedCardAction {
  const event =
    raw.event && typeof raw.event === "object"
      ? (raw.event as Record<string, unknown>)
      : raw;
  const operator =
    event.operator && typeof event.operator === "object"
      ? (event.operator as Record<string, unknown>)
      : {};
  const action =
    event.action && typeof event.action === "object"
      ? (event.action as Record<string, unknown>)
      : {};
  const context =
    event.context && typeof event.context === "object"
      ? (event.context as Record<string, unknown>)
      : {};

  const actorOpenId =
    typeof event.operator_id === "string"
      ? event.operator_id
      : typeof operator.open_id === "string"
        ? operator.open_id
        : typeof event.open_id === "string"
          ? event.open_id
          : "";

  let actionValue: Record<string, unknown> = {};
  if (
    action.value &&
    typeof action.value === "object" &&
    !Array.isArray(action.value)
  ) {
    actionValue = action.value as Record<string, unknown>;
  } else if (typeof event.action_value === "string") {
    try {
      const parsed = JSON.parse(event.action_value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        actionValue = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore malformed JSON string
    }
  } else if (
    event.action_value &&
    typeof event.action_value === "object" &&
    !Array.isArray(event.action_value)
  ) {
    actionValue = event.action_value as Record<string, unknown>;
  }

  return {
    actorOpenId,
    actionValue,
    cardToken: typeof event.token === "string" ? event.token : undefined,
    messageId:
      typeof event.message_id === "string"
        ? event.message_id
        : typeof context.open_message_id === "string"
          ? context.open_message_id
          : undefined,
    chatId:
      typeof event.chat_id === "string"
        ? event.chat_id
        : typeof context.open_chat_id === "string"
          ? context.open_chat_id
          : undefined,
  };
}

/**
 * Updates an interactive Feishu card after a button click using its callback token,
 * replacing action buttons with a resolved status note so the UI reflects the click.
 */
export async function updateCardAfterAction(
  token: string,
  card: FeishuCardJson,
  statusText: string,
  opts: { execFn?: ExecFn; cwd?: string } = {},
): Promise<void> {
  if (!token) {
    throw new Error("updateCardAfterAction requires a non-empty callback token");
  }
  const resolvedElements = card.elements
    .filter((el) => el.tag !== "action")
    .concat([
      {
        tag: "note",
        elements: [{ tag: "plain_text", content: statusText }],
      },
    ]);

  const body = {
    token,
    card: {
      config: card.config,
      header: card.header,
      elements: resolvedElements,
    },
  };

  await runLarkCli(
    [
      "api",
      "POST",
      "/open-apis/interactive/v1/card/update",
      "--data",
      JSON.stringify(body),
    ],
    {
      identity: "bot",
      cwd: opts.cwd,
      execFn: opts.execFn,
    },
  );
}

/**
 * Waits for a single `card.action.trigger` event via `lark-cli event consume`.
 */
export async function consumeNextCardAction(
  opts: { timeout?: string; runEventStream?: EventStreamRunner } = {},
): Promise<ConsumedCardAction> {
  const timeout = opts.timeout ?? "5m";
  const runner = opts.runEventStream ?? defaultEventStreamRunner;
  const lines = await runner([
    "event",
    "consume",
    "card.action.trigger",
    "--as",
    "bot",
    "--max-events",
    "1",
    "--timeout",
    timeout,
  ]);
  return parseCardActionEvent(findFirstJsonLine(lines));
}

/**
 * Parses a raw `im.message.receive_v1` NDJSON event object.
 */
export function parseUserMessageEvent(
  raw: Record<string, unknown>,
): ConsumedUserMessage {
  const event =
    raw.event && typeof raw.event === "object"
      ? (raw.event as Record<string, unknown>)
      : raw;
  const sender =
    event.sender && typeof event.sender === "object"
      ? (event.sender as Record<string, unknown>)
      : {};
  const senderId =
    sender.sender_id && typeof sender.sender_id === "object"
      ? (sender.sender_id as Record<string, unknown>)
      : {};
  const message =
    event.message && typeof event.message === "object"
      ? (event.message as Record<string, unknown>)
      : {};

  let text = "";
  if (typeof message.content === "string") {
    try {
      const contentObj = JSON.parse(message.content) as Record<string, unknown>;
      text =
        typeof contentObj.text === "string"
          ? contentObj.text
          : message.content;
    } catch {
      text = message.content;
    }
  }

  return {
    senderOpenId:
      typeof senderId.open_id === "string" ? senderId.open_id : "",
    chatId: typeof message.chat_id === "string" ? message.chat_id : "",
    messageId: typeof message.message_id === "string" ? message.message_id : "",
    messageType:
      typeof message.message_type === "string" ? message.message_type : "text",
    text: text.trim(),
    rawEvent: raw,
  };
}

/**
 * Waits for a single `im.message.receive_v1` event via `lark-cli event consume`.
 */
export async function consumeNextUserMessage(
  opts: { timeout?: string; runEventStream?: EventStreamRunner } = {},
): Promise<ConsumedUserMessage> {
  const timeout = opts.timeout ?? "5m";
  const runner = opts.runEventStream ?? defaultEventStreamRunner;
  const lines = await runner([
    "event",
    "consume",
    "im.message.receive_v1",
    "--as",
    "bot",
    "--max-events",
    "1",
    "--timeout",
    timeout,
  ]);
  return parseUserMessageEvent(findFirstJsonLine(lines));
}
