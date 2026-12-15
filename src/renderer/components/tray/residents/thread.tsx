import { MessageCircle } from 'lucide-react'
import type { ApiMessage } from '@shared/lib/types/api'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import { defineTrayResident, type TrayScope } from '../tray-resident'
import { ThreadTrayPanel } from '@renderer/components/threads/thread-tray-content'
import { useThreadSummaries } from '@renderer/hooks/use-session-threads'

declare module '../tray-resident' {
  interface TrayUtilityTargets {
    /** The message the thread is on. */
    thread: ApiMessage | null
  }
}

function Count({ agentSlug, sessionId }: TrayScope) {
  const count = useThreadSummaries(agentSlug, sessionId).size
  if (!count) return null
  return <span className="text-xs tabular-nums text-muted-foreground" title="Threads in this session">{count}</span>
}

/**
 * A thread on a session message, Slack's "reply in thread": one tab per
 * thread, and one more, with no message, listing every thread in the session.
 */
export default defineTrayResident({
  id: 'thread',
  label: 'Threads',
  Icon: MessageCircle,
  keyFor: (message) => message?.id ?? 'none',
  titleFor: (message) => {
    const sender = message?.sender?.name ?? (message ? parseUserMessageParts(message.content.text).sender : null)
    if (!message) return 'Threads'
    return sender ? `Thread · ${sender}` : 'Thread'
  },
  Panel: ThreadTrayPanel,
  Count,
})
