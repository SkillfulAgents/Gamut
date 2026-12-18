import { MessagesCircleIcon } from '@renderer/components/threads/messages-circle-icon'
import { ThreadPanel, type ThreadTarget } from '@renderer/components/threads/thread-panel'
import { useSessionThreads } from '@renderer/hooks/use-session-threads'
import { defineTrayResident, type TrayScope } from '../tray-resident'

declare module '../tray-resident' {
  interface TrayUtilityTargets {
    threads: ThreadTarget | null
  }
}

function Count({ agentSlug, sessionId }: TrayScope) {
  const count = useSessionThreads(agentSlug, sessionId).data?.length
  if (!count) return null
  return <span className="text-xs tabular-nums text-muted-foreground" title="Threads in this session">{count}</span>
}

export default defineTrayResident({ id: 'threads', label: 'Threads', Icon: MessagesCircleIcon, Panel: ThreadPanel, Count })
