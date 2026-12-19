import type { Root } from 'hast'
import { liftReferences } from './rehype-lift-references'
import { THREAD_REFERENCE } from './thread-reference'

export const SENT_THREAD_TAG = 'sent-thread-chip'

/** Draws the thread a sent message refers to as the chip it was written with. */
export function rehypeSentThreads() {
  return (tree: Root) => liftReferences(tree, THREAD_REFERENCE, SENT_THREAD_TAG, (match) => ({ dataThreadTitle: match[1], dataThreadId: match[2] }))
}
