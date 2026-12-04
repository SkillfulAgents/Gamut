import { useSyncExternalStore } from 'react'
import { getGoogleAccessNotice, type GoogleAccessNotice, type LoginService } from './google-access-notice'

/** A login held until the person answers the notice. Only the first answer counts. */
export interface PendingGoogleAccess {
  notice: GoogleAccessNotice
  agree: () => void
  decline: () => void
}

// Module state, so any hook can ask and the one `GoogleAccessDialog` at the app's root answers.
let pending: PendingGoogleAccess | null = null
const listeners = new Set<() => void>()

function setPending(next: PendingGoogleAccess | null): void {
  pending = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getPendingGoogleAccess(): PendingGoogleAccess | null {
  return pending
}

export function usePendingGoogleAccess(): PendingGoogleAccess | null {
  return useSyncExternalStore(subscribe, getPendingGoogleAccess, () => null)
}

/**
 * The one gate in front of every service login. For a Google service, `start`
 * runs only when the person agrees to the notice, inside that click, so a
 * window it opens is not blocked. Otherwise it runs right away. Resolves to
 * 'declined', with nothing started, when the notice is closed any other way or
 * `signal` aborts because the screen that asked is gone.
 */
export function afterGoogleAccessConsent<T>(
  service: LoginService | undefined,
  start: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T | 'declined'> {
  const notice = service ? getGoogleAccessNotice(service) : null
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
    const request: PendingGoogleAccess = {
      notice,
      agree: settle(() => { start().then(resolve, reject) }),
      decline: settle(() => resolve('declined')),
    }
    signal?.addEventListener('abort', request.decline)
    setPending(request)
  })
}
