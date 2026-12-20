import { MessagesCircleIcon } from '@renderer/components/threads/messages-circle-icon'
import { useThreads } from '@renderer/context/thread-context-value'
import type { Chip } from '@renderer/lib/chip-marker'
import { formatThreadReference } from '@renderer/lib/thread-reference'
import type { ComposerChipKind } from './composer-chips'

/** A thread's chip reads the same in the message box and in a sent bubble. */
const THREAD_CHIP_CLASS =
  'inline-flex items-baseline gap-1 rounded-sm bg-foreground/[0.08] px-1 text-[0.92em] font-normal text-foreground'

interface ThreadChipViewProps {
  threadId: string
  title: string
  'data-testid': string
  /** In the message box the chip is one atom of the text: Tab moves past it, not into it. */
  tabIndex?: number
}

/** Where the session's threads can be opened, a click opens this one, in the message box as in a sent message. */
function ThreadChipView({ threadId, title, ...props }: ThreadChipViewProps) {
  const threads = useThreads()
  const contents = <><MessagesCircleIcon className="size-3 self-center" aria-hidden />{title || 'Thread'}</>
  return threads
    ? <button type="button" className={`${THREAD_CHIP_CLASS} hover:bg-foreground/[0.14]`} onClick={() => threads.openThread(threadId)} {...props}>{contents}</button>
    : <span className={THREAD_CHIP_CLASS} data-testid={props['data-testid']}>{contents}</span>
}

export function SentThreadChip({ 'data-thread-id': threadId, 'data-thread-title': title }: { 'data-thread-id': string; 'data-thread-title': string }) {
  return <ThreadChipView threadId={threadId} title={title} data-testid="sent-thread-chip" />
}

/**
 * One of the session's threads, brought into a message with "Reply in main":
 * the referent is the thread's session id, the label its title. The agent is
 * told which session to read. React draws the whole chip into its slot, so it
 * can open the thread.
 */
export const threadChip: ComposerChipKind = {
  kind: 'thread',
  referent: /^[A-Za-z0-9_-]+$/,
  render: () => ['span', { 'data-chip-icon': '' }],
  Icon: ({ chip }: { chip: Chip }) => <ThreadChipView threadId={chip.referent} title={chip.label} data-testid="thread-chip" tabIndex={-1} />,
  toAgentText: (chip) => formatThreadReference(chip.referent, chip.label),
}
