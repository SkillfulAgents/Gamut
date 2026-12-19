/**
 * How a message names one of its session's threads to the agent. The thread
 * chip writes it where the chip stood; the sent bubble reads it back to draw
 * the chip again. A thread is a session of the agent's own, so the agent reads
 * it with the session-history helper its prompt already describes, and
 * `--since-fork` leaves out the history the thread copied from this session.
 */
export const THREAD_REFERENCE = /\[Thread "([^"\]\n]*)" - session ([A-Za-z0-9_-]+): [^\]\n]*\]/

/** A title on one line with nothing Markdown or the reference itself would read as syntax. */
function referenceTitle(title: string): string {
  return title.replace(/["[\]*_`~<>\\]/g, '').replace(/\s+/g, ' ').trim()
}

export function formatThreadReference(threadId: string, title: string): string {
  return `[Thread "${referenceTitle(title)}" - session ${threadId}: a side conversation about one message of this session. Read it before you answer, with read-session.py ${threadId} --since-fork]`
}
