import type { ReplyMessage } from "./chat-stream";
import type { AttachmentInfo, ChatMessageView } from "@myagent/protocol-sdk";

export function parseCommittedChat(value: unknown, sessionId: string, messageId: unknown) {
  if (!value || typeof value !== "object") return null;
  const { user, assistant } = value as { user?: unknown; assistant?: unknown };
  const row = (input: unknown, role: "user" | "assistant") => {
    if (!input || typeof input !== "object") return null;
    const item = input as Partial<ChatMessageView>;
    return Number.isSafeInteger(item.id) && item.id! > 0 &&
      item.role === role && item.sessionId === sessionId && typeof item.content === "string" &&
      Number.isSafeInteger(item.createdAt) ? item as ChatMessageView : null;
  };
  const savedUser = row(user, "user");
  const savedAssistant = row(assistant, "assistant");
  if (!savedUser || (assistant !== null && (!savedAssistant || savedAssistant.id !== messageId))
    || (assistant === null && messageId !== undefined)) return null;
  return { user: savedUser, assistant: savedAssistant };
}

/** Older daemons can finish without a persisted row. Keep the last visible
 * text even if the following history read fails. */
export function snapshotReply(message: ReplyMessage): ChatMessageView {
  if (!message.liveText) return message;
  const { liveText, ...draft } = message;
  return { ...draft, content: liveText.getState() };
}

/** Replace only this turn's optimistic rows. Existing history stays referentially stable. */
export function applyCommittedChat(
  messages: ReplyMessage[],
  saved: NonNullable<ReturnType<typeof parseCommittedChat>>,
  images: string[],
  attachments: AttachmentInfo[] | undefined
): ChatMessageView[] {
  let live: ChatMessageView | undefined;
  let previousUser: ChatMessageView | undefined;
  for (let index = messages.length - 1; index >= 0 && (!live || !previousUser); index--) {
    const item = messages[index];
    if (item.id === -1) live ??= snapshotReply(item);
    if (item.id === saved.user.id || item.id === -2) previousUser ??= item;
  }
  const history = messages.filter((item) => item.id >= 0 && item.id !== saved.user.id && item.id !== saved.assistant?.id);
  return [...history,
    { ...saved.user, images: previousUser?.images ?? (images.length ? images : undefined),
      attachments: saved.user.attachments ?? previousUser?.attachments ?? attachments },
    ...(saved.assistant ? [{ ...live, ...saved.assistant }] : [])
  ].slice(-200);
}
