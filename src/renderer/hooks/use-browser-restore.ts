import { useCallback, useState } from 'react'
import { apiFetch } from '@renderer/lib/api'
import { browserLostFor, clearBrowserActive, setBrowserLost, setBrowserRestored } from '@renderer/hooks/use-message-stream'

/**
 * What the drawer can do with a browser that went away by itself (a cloud
 * provider's timeout): restore it, which the container does by reopening its
 * tabs where they were, or let it go. The container broadcasts either outcome
 * on the session's stream too; the answer here only makes it show at once.
 */
export function useBrowserRestore(agentSlug: string, sessionId: string) {
  const [pending, setPending] = useState<'restoring' | 'dismissing' | null>(null)
  const [error, setError] = useState<string | null>(null)

  /** Read where the browser is now, after an answer that changed nothing here. */
  const resync = useCallback(async () => {
    const status = await apiFetch(`/api/agents/${agentSlug}/browser/status`).then((res) => res.json()) as { active?: boolean; sessionIds?: string[]; lost?: unknown }
    const lost = browserLostFor(status.lost, sessionId)
    if (lost) setBrowserLost(sessionId, lost)
    else if (status.active && (status.sessionIds ?? []).includes(sessionId)) setBrowserRestored(sessionId)
    else clearBrowserActive(sessionId)
  }, [agentSlug, sessionId])

  const restore = useCallback(async () => {
    setPending('restoring')
    setError(null)
    try {
      const res = await apiFetch(`/api/agents/${agentSlug}/browser/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      })
      const body = await res.json().catch(() => ({})) as { restored?: boolean; error?: string }
      if (!res.ok) {
        setError(body.error || 'The browser could not be reopened')
        return
      }
      // Not restored here: another session (or the agent) brought it back, or let it go.
      if (body.restored) setBrowserRestored(sessionId)
      else await resync()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The browser could not be reopened')
    } finally {
      setPending(null)
    }
  }, [agentSlug, sessionId, resync])

  /** Let the lost browser go: its tabs are not brought back for this session, and the drawer closes. */
  const dismiss = useCallback(async () => {
    setPending('dismissing')
    setError(null)
    try {
      await apiFetch(`/api/agents/${agentSlug}/browser/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      })
      clearBrowserActive(sessionId)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The browser could not be closed')
    } finally {
      setPending(null)
    }
  }, [agentSlug, sessionId])

  return { restore, dismiss, pending, error }
}
