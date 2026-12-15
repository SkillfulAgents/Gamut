/** What the side chats tab shows: one chat, the chats on one answer, or every chat in the session (null). */
export type SideChatTarget = { chatId: string } | { messageId: string } | null

export const SIDE_CHATS_RESIDENT_ID = 'side-chats'
export const SIDE_CHATS_TAB_KEY = `utility:${encodeURIComponent(SIDE_CHATS_RESIDENT_ID)}`

/** Shown on a side chat until its first message names it. */
export const UNNAMED_SIDE_CHAT = 'Side chat'

/** The first words of a message, plain, as a side chat's name. */
export function sideChatNameFrom(text: string): string {
  const plain = text.replace(/\s+/g, ' ').trim()
  return plain.length > 48 ? `${plain.slice(0, 48).trimEnd()}…` : plain || UNNAMED_SIDE_CHAT
}
