import { MessagesCircleIcon } from '@renderer/components/threads/messages-circle-icon'
import { formatThreadReference } from '@renderer/lib/thread-reference'
import type { ComposerChipKind } from './composer-chips'

/** A thread's chip reads the same in the message box and in a sent bubble. */
export const THREAD_CHIP_CLASS =
  'inline-flex items-baseline gap-1 rounded-sm bg-foreground/[0.08] px-1 text-[0.92em] font-normal text-foreground [&_[data-chip-icon]]:self-center'

export const ThreadChipIcon = () => <MessagesCircleIcon className="size-3 self-center" aria-hidden />

/**
 * One of the session's threads, brought into a message with "Reply in main":
 * the referent is the thread's session id, the label its title. The agent is
 * told which session to read.
 */
export const threadChip: ComposerChipKind = {
  kind: 'thread',
  referent: /^[A-Za-z0-9_-]+$/,
  render: (chip) => ['span', { 'data-testid': 'thread-chip', class: THREAD_CHIP_CLASS }, ['span', { 'data-chip-icon': '' }], ['span', chip.label]],
  Icon: ThreadChipIcon,
  toAgentText: (chip) => formatThreadReference(chip.referent, chip.label),
}
