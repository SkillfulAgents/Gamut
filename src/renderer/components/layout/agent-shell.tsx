import { Outlet, useParams, useNavigate } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useUser } from '@renderer/context/user-context'
import { getUserImage } from '@shared/lib/user-profile-schema'
import { personColorOf } from '@shared/lib/person-color'
import { useMessageStream } from '@renderer/hooks/use-message-stream'
import { requestVoiceMode } from '@renderer/lib/voice-mode-handoff'
import { nextMessageOrder } from '@renderer/lib/message-refresh'
import { useStartAgent, useStopAgent } from '@renderer/hooks/use-agents'
import { useSidebar } from '@renderer/components/ui/sidebar'
import { useFullScreen } from '@renderer/hooks/use-fullscreen'
import { isElectron, getPlatform } from '@renderer/lib/env'
import { ErrorBoundary } from '@renderer/components/ui/error-boundary'
import {
  PendingMessagesProvider,
  useOutgoingMessages,
  StreamContextUsageProvider,
  type PendingMessagesContextValue,
} from '@renderer/context/pending-messages-context'
import { clearPendingSessionSeed, peekPendingSessionSeed } from '@renderer/context/pending-session-seed'
import { DashboardHeaderProvider } from '@renderer/context/dashboard-header-context'
import type { PendingMessage } from '@renderer/components/messages/pending-message'
import { ContentShell } from './content-shell'
import { AgentHeader } from './agent-header'
import { AgentBanners } from './agent-banners'

// Stable empty array so a session without pending messages doesn't re-render consumers.
const EMPTY_PENDING_MESSAGES: PendingMessage[] = []

/**
 * The agent layout binds the window's outgoing messages to the current
 * session and holds the session stream across the agent's sub-views.
 *
 * It is also the shared layout — it owns the agent header chrome (`AgentHeader`)
 * and agent-level banners (`AgentBanners`) above a single `<Outlet/>`, so every
 * sub-view (the agent body index, plus the api-logs/connections/secrets leaf routes)
 * inherits one mounted header instead of re-rendering its own.
 *
 * The agent slug AND the active sessionId both come from the route:
 * `useParams({ strict: false })` returns the deepest match's params, so on the
 * session leaf it surfaces the child `sessionId` to this parent layout, driving
 * holder #1 of the two-holder EventSource directly off the URL.
 */
export function AgentShell() {
  const params = useParams({ strict: false }) as { slug?: string; sessionId?: string }
  const slug = params.slug ?? null
  const activeSessionId = params.sessionId ?? null

  const navigate = useNavigate()

  const { user, isAuthMode, canUseAgent } = useUser()
  const isViewOnly = slug ? !canUseAgent(slug) : false
  const startAgent = useStartAgent()
  const stopAgent = useStopAgent()
  const { state: sidebarState } = useSidebar()
  const isFullScreen = useFullScreen()
  const needsTrafficLightPadding =
    isElectron() && getPlatform() === 'darwin' && sidebarState === 'collapsed' && !isFullScreen
  const { pendingBySession, pendingVersion, notify } = useOutgoingMessages()
  const copiedSeedSessionIdsRef = useRef(new Set<string>())
  const committedRef = useRef(false)

  const getPendingMessages = useCallback(
    (sessionId: string | null) => {
      if (!sessionId) return EMPTY_PENDING_MESSAGES
      const existing = pendingBySession.get(sessionId)
      if (existing) return existing
      // Read without consuming while this shell is still mounting. StrictMode
      // and concurrent React can discard a render before it commits, so
      // the module-level seed is cleared by the mount effect below. Once the
      // shell has committed, a copy made later (a session
      // route that loads after the shell) takes the seed there and then: no
      // render of the shell is due to clear it, and a seed left behind would
      // be copied again after the transcript has replaced the row.
      const seeded = peekPendingSessionSeed(sessionId)
      if (seeded) {
        const arr = [
          {
            ...seeded,
            sender: isAuthMode && user ? { id: user.id, name: user.name, email: user.email, image: getUserImage(user), avatarColor: personColorOf(user.avatarColor) } : seeded.sender,
          },
        ]
        pendingBySession.set(sessionId, arr)
        if (committedRef.current) clearPendingSessionSeed(sessionId)
        else copiedSeedSessionIdsRef.current.add(sessionId)
        return arr
      }
      return EMPTY_PENDING_MESSAGES
    },
    [isAuthMode, user, pendingBySession],
  )

  useEffect(() => {
    committedRef.current = true
    for (const sessionId of copiedSeedSessionIdsRef.current) {
      clearPendingSessionSeed(sessionId)
    }
    copiedSeedSessionIdsRef.current.clear()
  }, [])

  const onMessageSent = useCallback(
    (content: string, localId: string, queued: boolean) => {
      if (!activeSessionId) return
      const existing = pendingBySession.get(activeSessionId) ?? []
      pendingBySession.set(activeSessionId, [
        ...existing,
        {
          localId,
          text: content,
          sentAt: Date.now(),
          queued,
          sender: isAuthMode && user ? { id: user.id, name: user.name, email: user.email, image: getUserImage(user), avatarColor: personColorOf(user.avatarColor) } : undefined,
        },
      ])
      notify()
    },
    [activeSessionId, isAuthMode, user, pendingBySession, notify],
  )

  // The POST response carries the server-assigned uuid and authoritative queued
  // decision — attach both to the optimistic entry so the uuid materializes a
  // non-queued copy by exact id match and the label/placement stay honest.
  const onMessageUuidAssigned = useCallback(
    (localId: string, uuid: string, queued: boolean) => {
      if (!activeSessionId) return
      const existing = pendingBySession.get(activeSessionId)
      if (!existing?.some((m) => m.localId === localId)) return
      pendingBySession.set(
        activeSessionId,
        existing.map((m) => (m.localId === localId ? { ...m, uuid, queued, acknowledged: nextMessageOrder() } : m)),
      )
      notify()
    },
    [activeSessionId, pendingBySession, notify],
  )

  const onPendingMessageAppeared = useCallback(
    (localId: string) => {
      if (!activeSessionId) return
      const existing = pendingBySession.get(activeSessionId)
      if (!existing?.some((m) => m.localId === localId)) return
      const remaining = existing.filter((m) => m.localId !== localId)
      if (remaining.length > 0) {
        pendingBySession.set(activeSessionId, remaining)
      } else {
        pendingBySession.delete(activeSessionId)
      }
      notify()
    },
    [activeSessionId, pendingBySession, notify],
  )

  // New session created with an initial message: the uuid is server-assigned
  // (from the create response), so it's known up-front — no re-keying needed.
  // Seed the outgoing copy before navigation so it survives the
  // index→session-leaf swap. AgentShell
  // stays mounted across that navigation, so the ghost is intact when the leaf
  // reads it via getPendingMessages.
  const onSessionCreated = useCallback(
    (newSessionId: string, initialMessage: string, messageUuid: string, options?: { voiceMode?: boolean; replace?: boolean }) => {
      if (options?.voiceMode) {
        // A session started by voice opens with the voice-mode notice, which
        // draws as a boundary once fetched — no ghost bubble for it. The
        // session composer comes up in voice mode instead.
        requestVoiceMode(newSessionId)
      } else {
        pendingBySession.set(newSessionId, [
          {
            localId: messageUuid,
            uuid: messageUuid,
            acknowledged: nextMessageOrder(),
            text: initialMessage,
            sentAt: Date.now(),
            sender: isAuthMode && user ? { id: user.id, name: user.name, email: user.email, image: getUserImage(user), avatarColor: personColorOf(user.avatarColor) } : undefined,
          },
        ])
      }
      if (slug) {
        void navigate({
          to: '/agents/$slug/sessions/$sessionId',
          params: { slug, sessionId: newSessionId },
          ...(options?.replace ? { replace: true } : {}),
        })
      }
    },
    [navigate, slug, isAuthMode, user, pendingBySession],
  )

  // Orphan cleanup: drop a deleted session's optimistic entry.
  const clearPendingMessagesForSession = useCallback((sessionId: string) => {
    if (pendingBySession.delete(sessionId)) notify()
  }, [pendingBySession, notify])

  // One object until a callback or the store's content changes. This shell
  // also renders for reasons no consumer cares about (the start/stop mutations,
  // the sidebar, full screen), and a new object each time re-rendered the whole
  // session view with it. `pendingVersion` is what tells consumers to read
  // `getPendingMessages` again: the map stays the same, so nothing else would.
  const value = useMemo<PendingMessagesContextValue>(
    () => ({
      getPendingMessages,
      onMessageSent,
      onMessageUuidAssigned,
      onPendingMessageAppeared,
      onSessionCreated,
      clearPendingMessagesForSession,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pendingVersion stands for the map's content
    [getPendingMessages, onMessageSent, onMessageUuidAssigned, onPendingMessageAppeared, onSessionCreated, clearPendingMessagesForSession, pendingVersion],
  )

  return (
    <PendingMessagesProvider value={value}>
      <StreamContextUsageHolder sessionId={activeSessionId} agentSlug={slug}>
        <DashboardHeaderProvider>
          <ContentShell
            needsTrafficLightPadding={needsTrafficLightPadding}
            floatingHeader={!!activeSessionId}
            headerContent={
              slug ? (
                <AgentHeader slug={slug} isViewOnly={isViewOnly} startAgent={startAgent} stopAgent={stopAgent} />
              ) : null
            }
          >
            {slug && <AgentBanners key={slug} slug={slug} startAgent={startAgent} />}
            <ErrorBoundary>
              <Outlet />
            </ErrorBoundary>
          </ContentShell>
        </DashboardHeaderProvider>
      </StreamContextUsageHolder>
    </PendingMessagesProvider>
  )
}

/**
 * Holder #1 of the two-holder EventSource pattern: keeps the stream ref-counted
 * open across leaf changes (SessionChatColumn is holder #2), and provides its
 * context usage. A component of its own so a `context_usage` event re-renders
 * it and the readers of `useStreamContextUsage`, not the shell: its children
 * are the shell's elements, which are unchanged when only this state moves.
 */
function StreamContextUsageHolder({
  sessionId,
  agentSlug,
  children,
}: {
  sessionId: string | null
  agentSlug: string | null
  children: ReactNode
}) {
  const { contextUsage } = useMessageStream(sessionId, agentSlug, ['contextUsage'])
  return <StreamContextUsageProvider value={contextUsage}>{children}</StreamContextUsageProvider>
}
