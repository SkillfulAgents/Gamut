import type { JsonlEntry } from '@shared/lib/types/agent'

/**
 * Whether a transcript row was copied into its session by a fork: the SDK
 * stamps every copied line with `forkedFrom`, and no line written afterwards.
 */
export function isForkCopiedRow(entry: JsonlEntry | undefined): boolean {
  // A transcript line is parsed, not validated: one holding a bare value is not an object to look in.
  return typeof entry === 'object' && entry !== null && 'forkedFrom' in entry && !!entry.forkedFrom
}

/**
 * The rows of a thread's transcript that were said in the thread.
 *
 * A thread is a fork of its parent session, so its transcript opens with the
 * parent's rows, which the parent already shows: the thread shows none of
 * them. Same contract as `ForkOwnRows`, for a reader that sees the rows one
 * at a time in file order.
 */
export class ThreadOwnRows {
  /** A copied row was read: the thread's own rows start after it, so nothing older is left to page to. */
  ownStart = false

  classify(entry: JsonlEntry): 'keep' | 'skip' {
    if (!isForkCopiedRow(entry)) return 'keep'
    this.ownStart = true
    return 'skip'
  }
}
