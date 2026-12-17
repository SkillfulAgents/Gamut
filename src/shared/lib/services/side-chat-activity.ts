export function sideChatActivity(replyCount: number, lastMessageUuid: string, lastActivity: string, text: string) {
  return { replyCount, lastMessageUuid, lastActivity, preview: text.replace(/\s+/g, ' ').trim().slice(0, 200) }
}
