import { MessagesCircleIcon } from '@renderer/components/threads/messages-circle-icon'
import { defineTrayResident } from '../tray-resident'
import { ThreadPanel } from '../../threads/thread-panel'
import type { ThreadView } from '@renderer/context/thread-context'

declare module '../tray-resident' {
  interface TrayUtilityTargets {
    threads: ThreadView | null
  }
}

export default defineTrayResident({
  id: 'threads', label: 'Threads', Icon: MessagesCircleIcon, Panel: ThreadPanel,
})
