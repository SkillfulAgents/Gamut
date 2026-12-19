import { useThreads } from '@renderer/context/thread-context'
import { THREAD_CHIP_CLASS, ThreadChipIcon } from './thread-chip'

/** A thread's chip in a sent message. Where the session's threads can be opened, a click opens this one. */
export function SentThreadChip({ 'data-thread-id': threadId, 'data-thread-title': title }: { 'data-thread-id': string; 'data-thread-title': string }) {
  const threads = useThreads()
  const contents = <><ThreadChipIcon />{title || 'Thread'}</>
  return threads
    ? <button type="button" className={`${THREAD_CHIP_CLASS} hover:bg-foreground/[0.14]`} data-testid="sent-thread-chip" onClick={() => threads.openThread(threadId)}>{contents}</button>
    : <span className={THREAD_CHIP_CLASS} data-testid="sent-thread-chip">{contents}</span>
}
