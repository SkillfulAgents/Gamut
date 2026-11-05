import { MessageCircle } from 'lucide-react'
import type { ApiMessage } from '@shared/lib/types/api'
import { parseUserMessageParts } from '@shared/lib/utils/user-message-parts'
import { defineTrayResident } from '../tray-resident'
import { ThreadTrayPanel } from '@renderer/components/threads/thread-tray-content'

declare module '../tray-resident' {
  interface TrayUtilityTargets {
    /** The message the thread is on. */
    thread: ApiMessage | null
  }
}

/** A thread on a session message, Slack's "reply in thread": one tab per thread. */
export default defineTrayResident({
  id: 'thread',
  label: 'Thread',
  Icon: MessageCircle,
  keyFor: (message) => message?.id ?? 'none',
  titleFor: (message) => {
    const sender = message?.sender?.name ?? (message ? parseUserMessageParts(message.content.text).sender : null)
    return sender ? `Thread · ${sender}` : 'Thread'
  },
  Panel: ThreadTrayPanel,
})
