import { MessagesCircleIcon } from '@renderer/components/side-chats/messages-circle-icon'
import { defineTrayResident, type TrayScope } from '../tray-resident'
import { SideChatsPanel } from '@renderer/components/side-chats/side-chats-panel'
import type { SideChatTarget } from '@renderer/components/side-chats/side-chat-tab'
import { useSideChats } from '@renderer/hooks/use-side-chats'

declare module '../tray-resident' {
  interface TrayUtilityTargets {
    'side-chats': SideChatTarget
  }
}

function Count({ agentSlug, sessionId }: TrayScope) {
  const count = useSideChats(agentSlug, sessionId).sideChats.length
  if (!count) return null
  return <span className="text-xs tabular-nums text-muted-foreground" title="Side chats on this session's answers">{count}</span>
}

/** Conversations with the agent beside the session, each started from one of its answers. One tab for all of them. */
export default defineTrayResident({
  id: 'side-chats',
  label: 'Side chats',
  Icon: MessagesCircleIcon,
  Panel: SideChatsPanel,
  Count,
})
