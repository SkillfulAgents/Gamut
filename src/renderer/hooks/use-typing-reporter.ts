import { useCallback, useRef } from 'react'
import { useSessionPath } from '@renderer/context/side-chat-scope'
import { useUser } from '@renderer/context/user-context'
import { apiFetch } from '@renderer/lib/api'

// Match the main session's cadence. The parent stream carries teammate typing
// too, scoped to the message being answered, without transmitting draft text.
export function useTypingReporter(agentSlug: string, sessionId: string | null, threadId?: string) {
  const { isAuthMode } = useUser()
  const sessionPath = useSessionPath()
  const last = useRef({ path: '', at: 0 })
  return useCallback(
    (value: string) => {
      if (!sessionId || !isAuthMode || !value) return
      const path =
        '/api/agents/' +
        agentSlug +
        '/sessions/' +
        sessionPath(sessionId) +
        '/typing' +
        (threadId ? '?thread=' + encodeURIComponent(threadId) : '')
      const now = Date.now()
      if (last.current.path === path && now - last.current.at < 3000) return
      last.current = { path, at: now }
      apiFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {})
    },
    [agentSlug, isAuthMode, sessionId, sessionPath, threadId],
  )
}
