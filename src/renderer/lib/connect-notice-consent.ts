import { useSyncExternalStore } from 'react'
import { getConnectNotice, type LoginService, type ShownConnectNotice } from './connect-notice'

/** A login held until the person answers the notice. Only the first answer counts. */
export interface PendingConnectNotice {
  notice: ShownConnectNotice
  agree: () => void
  decline: () => void
}

// Module state, so any hook can ask and the one `ConnectNoticeDialog` at the app's root answers.
let pending: PendingConnectNotice | null = null
const listeners = new Set<() => void>()

function setPending(next: PendingConnectNotice | null): void {
  pending = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getPendingConnectNotice(): PendingConnectNotice | null {
  return pending
}

export function usePendingConnectNotice(): PendingConnectNotice | null {
  return useSyncExternalStore(subscribe, getPendingConnectNotice, () => null)
}

/**
 * The one gate in front of every service login. For a service with a connect
 * notice, `start` runs only when the person agrees to it, inside that click,
 * so a window it opens is not blocked. Otherwise it runs right away. Resolves
 * to 'declined', with nothing started, when the notice is closed any other way
 * or `signal` aborts because the screen that asked is gone.
 */
export function afterConnectNoticeConsent<T>(
  service: LoginService | undefined,
  start: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T | 'declined'> {
  const notice = service ? getConnectNotice(service) : null
  if (!notice) return start()
  // One notice at a time: a newer login replaces one still unanswered.
  pending?.decline()
  return new Promise((resolve, reject) => {
    const settle = (answer: () => void) => () => {
      if (pending !== request) return
      signal?.removeEventListener('abort', request.decline)
      setPending(null)
      answer()
    }
    const request: PendingConnectNotice = {
      notice,
      agree: settle(() => { start().then(resolve, reject) }),
      decline: settle(() => resolve('declined')),
    }
    signal?.addEventListener('abort', request.decline)
    setPending(request)
  })
}
