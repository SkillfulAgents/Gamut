import { useMemo, useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { useAgents } from '@renderer/hooks/use-agents'
import { collectAgentCalls, findCalledAgent, invocationState, invokedSessionQuery } from '@renderer/components/tray/agent-calls'
import type { ActivityWait } from '@renderer/components/messages/activity-card'
import type { ApiMessageOrBoundary, ApiSession, ApiSessionWait } from '@shared/lib/types/api'

const NO_WAITS: ApiSessionWait[] = []
export type OpenWait = ActivityWait & Required<Pick<ActivityWait, 'wait'>>

/** Everything the session waits on, of whatever kind. A server from before `waits` lists only the sessions it waits on. */
export function sessionWaits(session: Pick<ApiSession, 'waits' | 'waitingOn'> | undefined): ApiSessionWait[] {
  return session?.waits ?? session?.waitingOn?.map(({ agentSlug, sessionId, waitId, openedAt, toolUseId }) => ({
    id: waitId, kind: 'agent-session', title: agentSlug, waitingFor: agentSlug, openedAt, stopEndsWork: false, toolUseId, session: { agentSlug, sessionId },
  })) ?? NO_WAITS
}

/**
 * The session's waits as its views list them: the one list the activity card,
 * the Stop dialog and the drawer share. The session read decides which rows
 * exist and names them, so a kind this client does not know gets a row too. A
 * wait on an agent's session is dressed with what the client knows of it: the
 * agent's name and face, what it was asked, whether it is at work.
 */
export function useSessionWaits(
  messages: ApiMessageOrBoundary[] | undefined, agentSlug: string, session: Pick<ApiSession, 'waits' | 'waitingOn'> | undefined,
): OpenWait[] {
  const { data: agents } = useAgents()
  const waits = useMemo(() => sessionWaits(session), [session])
  const onSessions = useMemo(() => waits.flatMap(wait => (wait.session ? [wait.session] : [])), [waits])
  const invocations = useMemo(() => (onSessions.length > 0 ? collectAgentCalls(messages, agentSlug) : []), [messages, agentSlug, onSessions])
  const calledSessions = useQueries({
    queries: onSessions.map(called => invokedSessionQuery(called.agentSlug, called.sessionId, true)),
  })
  return waits.map((wait): OpenWait => {
    const open = { id: wait.id, openedAt: wait.openedAt }
    const { session: called } = wait
    if (!called) {
      return {
        key: wait.id, name: wait.title, waitingFor: wait.waitingFor, detail: wait.detail ?? '', state: 'working', stopEndsWork: wait.stopEndsWork, wait: open,
        ...(wait.kind === 'host-script' ? { opens: { utility: 'background', target: wait.id } } : {}),
      }
    }
    const agent = findCalledAgent(called.agentSlug, agents)
    const name = agent?.name ?? called.agentSlug
    const call = invocations.find(entry => wait.toolUseId
      ? entry.toolUseId === wait.toolUseId
      : entry.sessionId === called.sessionId && (findCalledAgent(entry.slug, agents)?.slug ?? entry.slug) === called.agentSlug)
    return {
      key: JSON.stringify([called.agentSlug, called.sessionId]),
      name,
      waitingFor: name,
      detail: call?.prompt ?? wait.detail ?? '',
      agent: agent ?? { slug: called.agentSlug, avatar: undefined },
      state: invocationState(calledSessions[onSessions.indexOf(called)], { pending: false, reportedStatus: 'running' }, true),
      stopEndsWork: wait.stopEndsWork,
      opens: { utility: 'invoked-agents', target: { slug: agent?.slug ?? called.agentSlug, sessionId: called.sessionId } },
      wait: open,
    }
  })
}

/** Keep the checkmarks for waits this view saw close during the active turn. */
export function useWaitActivity(openWaits: OpenWait[], activeTurn: string | null): ActivityWait[] {
  const [seen, setSeen] = useState({ turn: activeTurn, waits: new Map<string, OpenWait>() })
  const sameTurn = seen.turn === activeTurn
  if (!sameTurn || (activeTurn && openWaits.some(wait => {
    const previous = seen.waits.get(wait.key)
    return previous?.wait.id !== wait.wait.id || previous.detail !== wait.detail || previous.name !== wait.name
  }))) {
    const waits = new Map(sameTurn ? seen.waits : undefined)
    if (activeTurn) for (const wait of openWaits) waits.set(wait.key, wait)
    setSeen({ turn: activeTurn, waits })
  }
  if (!activeTurn || !sameTurn) return openWaits
  const openKeys = new Set(openWaits.map(wait => wait.key))
  const closed = [...seen.waits.values()].filter(wait => !openKeys.has(wait.key))
  return [...openWaits, ...closed.map((wait): ActivityWait => ({ ...wait, wait: undefined, state: 'idle' }))]
}
