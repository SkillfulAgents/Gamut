// Order cache reads, POST acknowledgments and stream echoes in this
// window. The clock can go backwards and two may share a millisecond.
let order = 0
export function nextMessageOrder(): number {
  return ++order
}

// A GET can already contain the server UUID while the sending window
// still has only its local ID. Let the request run, but wait to publish
// that response until the POST has joined the two IDs (or failed). This
// is per session, survives navigation, and holds no message content.
const sending = new Map<string, Set<Promise<void>>>()

// In-app navigation keeps this window's outgoing copies. A real unload
// would destroy them before we have a server UUID.
function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault()
}

export function beginMessageSend(sessionId: string): () => void {
  const { promise, resolve } = Promise.withResolvers<void>()
  const sends = sending.get(sessionId) ?? new Set<Promise<void>>()
  if (!sending.size) window.addEventListener('beforeunload', warnBeforeUnload)
  sends.add(promise)
  sending.set(sessionId, sends)
  return () => {
    resolve()
    if (sends.delete(promise) && !sends.size) sending.delete(sessionId)
    if (!sending.size) window.removeEventListener('beforeunload', warnBeforeUnload)
  }
}

export async function waitForMessageIds(sessionId: string, signal: AbortSignal): Promise<void> {
  const sends = sending.get(sessionId)
  if (!sends?.size) return
  signal.throwIfAborted()
  const { promise, reject } = Promise.withResolvers<void>()
  const abort = () => reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    await Promise.race([Promise.all(sends), promise])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}
