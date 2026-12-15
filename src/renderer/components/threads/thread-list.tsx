import { useMemo } from 'react'
import type { ApiMessage } from '@shared/lib/types/api'
import { plainUserTags } from '@shared/lib/utils/mentions'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import { ConversationRow } from '@renderer/components/tray/conversation-row'
import { useMessages } from '@renderer/hooks/use-messages'
import { useThreadSummaries } from '@renderer/hooks/use-session-threads'

interface ThreadListProps {
  agentSlug: string
  sessionId: string
  onOpen: (parent: ApiMessage) => void
}

const plain = (text: string) => plainUserTags(text).replace(/\s+/g, ' ').trim()

/** Every thread in the session, latest reply first: the message it is on, its latest reply, who and how many. */
export function ThreadList({ agentSlug, sessionId, onOpen }: ThreadListProps) {
  const summaries = useThreadSummaries(agentSlug, sessionId)
  const { data: messages } = useMessages(sessionId, agentSlug)
  const threads = useMemo(() => {
    const byId = new Map<string, ApiMessage>()
    for (const item of messages ?? []) {
      if (item.type === 'user' && 'content' in item && typeof item.content === 'object') byId.set(item.id, item as ApiMessage)
    }
    return [...summaries.values()]
      .sort((a, b) => b.lastReplyAt.localeCompare(a.lastReplyAt))
      .flatMap((summary) => {
        const parent = byId.get(summary.parentMessageUuid)
        // A thread whose message is no longer in the transcript has nothing to open.
        return parent ? [{ summary, parent, parts: parseUserMessageParts(parent.content.text) }] : []
      })
  }, [summaries, messages])

  return (
    <div className="h-full min-h-0 overflow-y-auto px-3 py-3" data-testid="thread-list">
      {threads.length === 0 ? (
        <p className="px-1 py-6 text-center text-sm text-muted-foreground">
          No threads yet. Hover a message that tags a teammate and choose Reply in thread.
        </p>
      ) : (
        <ul className="space-y-1.5">
          {threads.map(({ summary, parent, parts }) => (
            <li key={summary.parentMessageUuid}>
              <ConversationRow
                title={plain(parts.text) || 'A message'}
                context={parent.sender?.name ?? parts.sender ?? undefined}
                preview={plain(summary.lastReplyText)}
                people={summary.repliers}
                replyCount={summary.replyCount}
                lastActivityAt={new Date(summary.lastReplyAt)}
                onOpen={() => onOpen(parent)}
                testId="thread-row"
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
