/** The thread resident's id in the session drawer, and one thread's tab key. */
export const THREAD_RESIDENT_ID = 'thread'

/** As SessionTray.openUtility builds it: `utility:<id>:<the resident's keyFor>`. */
export function threadTabKey(parentMessageUuid: string): string {
  return `utility:${encodeURIComponent(THREAD_RESIDENT_ID)}:${parentMessageUuid}`
}
