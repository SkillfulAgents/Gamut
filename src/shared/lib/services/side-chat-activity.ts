import type { SessionMetadata } from '@shared/lib/types/agent'

export function sideChatActivity(replyCount: number, lastMessageUuid: string, lastActivity: string, text: string) {
  return { replyCount, lastMessageUuid, lastActivity, preview: text.replace(/\s+/g, ' ').trim().slice(0, 200) }
}

export function readCount(meta: SessionMetadata, userId: string): number {
  const saved = meta.sideChatReadCounts?.[userId]
  return typeof saved === 'number' ? saved : !meta.sideChat?.discussionId && meta.creationSetup?.userId === userId ? 1 : 0
}
