export interface ImMention {
  id: string;
  key: string;
  name: string;
}

export interface ParsedImMessage {
  messageId: string;
  eventId: string;
  chatId: string;
  chatType: "p2p" | "group";
  senderId: string;
  senderType: "user" | "bot";
  messageType: string;
  content: string;
  rootId?: string;
  replyTo?: string;
  threadId?: string;
  mentions: ImMention[];
  raw: Record<string, unknown>;
}

export interface ParsedCardAction {
  eventId: string;
  operatorId: string;
  chatId: string;
  messageId: string;
  token: string;
  actionTag: string;
  actionName?: string;
  actionValue: Record<string, unknown>;
  option?: string;
  formValue?: Record<string, unknown>;
  raw: Record<string, unknown>;
}

function asRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function parseOptionalJsonObject(val: unknown): Record<string, unknown> | undefined {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  if (typeof val === "string" && val.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(val) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function parseMentions(rawMentions: unknown): ImMention[] {
  if (!Array.isArray(rawMentions)) return [];
  const out: ImMention[] = [];
  for (const item of rawMentions) {
    const rec = asRecord(item);
    const idObj = asRecord(rec.id);
    const id =
      asNonEmptyString(rec.id) ??
      asNonEmptyString(idObj.open_id) ??
      "";
    const key = asNonEmptyString(rec.key) ?? "";
    const name = asNonEmptyString(rec.name) ?? "";
    if (id || key || name) {
      out.push({ id, key, name });
    }
  }
  return out;
}

/**
 * Parses `im.message.receive_v1` events emitted by `lark-cli event consume`
 * (flat v1.0.100+ schema) with safe fallback to nested raw OAPI V2 envelopes.
 */
export function parseImMessageEvent(
  raw: Record<string, unknown>,
): ParsedImMessage {
  const header = asRecord(raw.header);
  const event = asRecord(raw.event);
  const message = asRecord(event.message);
  const sender = asRecord(event.sender);
  const senderIdObj = asRecord(sender.sender_id);

  const messageId =
    asNonEmptyString(raw.message_id) ??
    asNonEmptyString(raw.id) ??
    asNonEmptyString(message.message_id) ??
    "";

  const eventId =
    asNonEmptyString(raw.event_id) ??
    asNonEmptyString(header.event_id) ??
    "";

  const chatId =
    asNonEmptyString(raw.chat_id) ??
    asNonEmptyString(message.chat_id) ??
    "";

  const rawChatType =
    asNonEmptyString(raw.chat_type) ??
    asNonEmptyString(message.chat_type);
  // Fail-closed: unknown/missing chat_type defaults to "group" (strictest gating)
  const chatType: "p2p" | "group" = rawChatType === "p2p" ? "p2p" : "group";

  const senderId =
    asNonEmptyString(raw.sender_id) ??
    asNonEmptyString(senderIdObj.open_id) ??
    "";

  const rawSenderType =
    asNonEmptyString(raw.sender_type) ??
    asNonEmptyString(sender.sender_type);
  // Treat any non-"user" sender (e.g. "bot", "app", unknown) as "bot" to prevent self-loops
  const senderType: "user" | "bot" = rawSenderType === "user" ? "user" : "bot";

  const messageType =
    asNonEmptyString(raw.message_type) ??
    asNonEmptyString(message.message_type) ??
    "text";

  // Flat lark-cli schema pre-renders .content as plain human-readable text.
  // Only nested raw OAPI JSON strings like {"text":"..."} should be unwrapped.
  let content = "";
  if (typeof raw.content === "string") {
    content = raw.content;
  } else if (typeof message.content === "string") {
    const parsedContent = parseOptionalJsonObject(message.content);
    content =
      parsedContent && typeof parsedContent.text === "string"
        ? parsedContent.text
        : message.content;
  }

  const rootId =
    asNonEmptyString(raw.root_id) ?? asNonEmptyString(message.root_id);
  const replyTo =
    asNonEmptyString(raw.reply_to) ?? asNonEmptyString(message.parent_id);
  const threadId =
    asNonEmptyString(raw.thread_id) ?? asNonEmptyString(message.thread_id);

  const mentions = parseMentions(raw.mentions ?? message.mentions);

  return {
    messageId,
    eventId,
    chatId,
    chatType,
    senderId,
    senderType,
    messageType,
    content: content.trim(),
    rootId,
    replyTo,
    threadId,
    mentions,
    raw,
  };
}

/**
 * Parses `card.action.trigger` events emitted by `lark-cli event consume`
 * (flat v1.0.100+ schema) with safe fallback to nested payloads.
 */
export function parseCardActionEvent(
  raw: Record<string, unknown>,
): ParsedCardAction {
  const header = asRecord(raw.header);
  const event = asRecord(raw.event);
  const operator = asRecord(event.operator);
  const action = asRecord(event.action);
  const context = asRecord(event.context);

  const eventId =
    asNonEmptyString(raw.event_id) ??
    asNonEmptyString(header.event_id) ??
    "";

  const operatorId =
    asNonEmptyString(raw.operator_id) ??
    asNonEmptyString(operator.open_id) ??
    "";

  const chatId =
    asNonEmptyString(raw.chat_id) ??
    asNonEmptyString(context.open_chat_id) ??
    "";

  const messageId =
    asNonEmptyString(raw.message_id) ??
    asNonEmptyString(context.open_message_id) ??
    "";

  const token =
    asNonEmptyString(raw.token) ??
    asNonEmptyString(event.token) ??
    "";

  const actionTag =
    asNonEmptyString(raw.action_tag) ??
    asNonEmptyString(action.tag) ??
    "button";

  const actionName =
    asNonEmptyString(raw.action_name) ?? asNonEmptyString(action.name);

  const actionValue =
    parseOptionalJsonObject(raw.action_value) ??
    parseOptionalJsonObject(action.value) ??
    {};

  const option =
    asNonEmptyString(raw.option) ?? asNonEmptyString(action.option);

  const formValue =
    parseOptionalJsonObject(raw.form_value) ??
    parseOptionalJsonObject(action.form_value);

  return {
    eventId,
    operatorId,
    chatId,
    messageId,
    token,
    actionTag,
    actionName,
    actionValue,
    option,
    formValue,
    raw,
  };
}
