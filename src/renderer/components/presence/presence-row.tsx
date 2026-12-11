import { Close as PopoverClose } from '@radix-ui/react-popover'
import { useNavigate } from '@tanstack/react-router'
import { ArrowUpRight, UserPlus } from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import { formatCompactDistance } from '@renderer/components/connections/utils'
import { useMinuteClock } from '@renderer/hooks/use-minute-clock'
import { AgentFace } from '@renderer/components/agents/agent-face'
import { AgentSharePopover } from '@renderer/components/agents/agent-share-popover'
import { MemberRosterPopover } from '@renderer/components/sharing/member-roster-popover'
import { Button } from '@renderer/components/ui/button'
import { UserAvatar } from '@renderer/components/ui/user-avatar'
import { AVATAR_FACE_KIND_CLASS, UserAvatarStack, type AvatarFaceKind } from '@renderer/components/ui/user-avatar-stack'
import { useUser } from '@renderer/context/user-context'
import { getUserImage } from '@shared/lib/user-profile-schema'
import { personColorOf } from '@shared/lib/person-color'
import { useAgentMemberAgents } from '@renderer/hooks/use-agent-member-agents'
import { useAgentMembers } from '@renderer/hooks/use-agent-members'
import { useAgentPresence } from '@renderer/hooks/use-presence'
import { useSession } from '@renderer/hooks/use-sessions'
import { presencePlaceKey, type PresencePlace } from '@shared/lib/presence/presence-schema'
import type { ApiSessionAgentParticipant, ApiSessionParticipant } from '@shared/lib/types/api'
import {
  buildPresenceRoster, rosterEntryName, rosterRowEntries, rosterSentence,
  type RosterEntry, type RosterGroup,
} from '@renderer/lib/presence-roster'

const NO_PEOPLE: never[] = []

/** How a face of each group is drawn: here in full color, everyone else as away. */
const FACE_KIND: Record<RosterGroup, AvatarFaceKind> = { here: 'here', tookPart: 'away', hasAccess: 'away' }
/**
 * What a list line says under the name of someone with no last message, by
 * the kind of place. In a session that is worth saying. A dashboard has no
 * messages, so it says who they are instead, as the member list does: a
 * person's email, and for an agent (which has none) that it has access.
 */
const NO_LAST_MESSAGE_LINE: Record<PresencePlace['kind'], (entry: RosterEntry) => string> = {
  session: () => 'Has not written here',
  dashboard: entry => entry.type === 'person' ? entry.person.email : 'Has access to this agent',
}

function Group({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="pt-1 first:pt-0" aria-label={title}>
      <div className="flex h-7 items-center justify-between px-2">
        <h3 className="text-[11px] font-medium text-muted-foreground">{title}</h3>
        {action}
      </div>
      <ul>{children}</ul>
    </section>
  )
}

/**
 * One person or agent in the list. Someone who wrote here is a button: it
 * takes the thread to their last message, through the `message` search
 * parameter the thread already lands on (a mention's click target), which
 * loads older pages of a long thread until the message is there.
 */
function EntryRow({ entry, place }: { entry: RosterEntry; place: PresencePlace['kind'] }) {
  const navigate = useNavigate()
  const kind = FACE_KIND[entry.group]
  const name = rosterEntryName(entry)
  const wrote = entry.lastWrote ? `Last wrote ${formatCompactDistance(new Date(entry.lastWrote.at))}` : null
  const body = (
    <>
      {entry.type === 'agent'
        ? <AgentFace agent={entry.agent} size={28} className={AVATAR_FACE_KIND_CLASS[kind]} />
        : <UserAvatar user={entry.person} size={28} className={AVATAR_FACE_KIND_CLASS[kind]} />}
      <span className="min-w-0 flex-1 text-left">
        <span className="block truncate text-xs font-medium">
          {name}
          {entry.type === 'person' && entry.isSelf && <span className="font-normal text-muted-foreground"> (you)</span>}
        </span>
        <span className="block truncate text-[11px] text-muted-foreground">{wrote ?? NO_LAST_MESSAGE_LINE[place](entry)}</span>
      </span>
      {entry.lastWrote && (
        <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-0 group-hover/entry:opacity-100 group-focus-visible/entry:opacity-100" aria-hidden="true" />
      )}
      <span className="shrink-0 text-[11px] capitalize text-muted-foreground">{entry.type === 'agent' ? 'Agent' : entry.role}</span>
    </>
  )
  const messageId = entry.lastWrote?.messageId
  return (
    <li>
      {messageId
        ? (
          // Closing the list shows the thread it would otherwise cover.
          <PopoverClose asChild>
            <button
              type="button"
              className="group/entry flex w-full items-center gap-2 rounded-item px-2 py-1.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              title="Go to their last message"
              aria-label={`${name}. ${wrote}. Go to their last message`}
              data-testid={`presence-row-session-jump-${entry.key}`}
              // Replaces the entry: the thread drops the target again once it has
              // landed (also a replace), so a pushed entry would leave a Back step
              // that goes nowhere.
              onClick={() => void navigate({ to: '.', search: (prev: Record<string, unknown>) => ({ ...prev, message: messageId }), replace: true })}
            >
              {body}
            </button>
          </PopoverClose>
        )
        : <div className="flex items-center gap-2 px-2 py-1.5">{body}</div>}
    </li>
  )
}

/**
 * A header's row of faces for one place of an agent, and the list it opens
 * (Here now, Took part, Has access). `wrote` is who took part: a session's
 * message authors, and nobody for a dashboard, which has none.
 */
function PresenceRow({ agentSlug, agentName, place, wrote, testId }: {
  agentSlug: string
  agentName: string
  place: PresencePlace
  wrote: { people: readonly ApiSessionParticipant[]; agents: readonly ApiSessionAgentParticipant[] }
  /** `presence-row-session` or `presence-row-dashboard`: both can be asked for by name in tests. */
  testId: string
}) {
  const { isAdmin, canAdminAgent, user } = useUser()
  const { data: members } = useAgentMembers(agentSlug)
  const memberAgents = useAgentMemberAgents(agentSlug)
  const { data: presence } = useAgentPresence(agentSlug)

  const placeKey = presencePlaceKey(place)
  const here = (presence ?? NO_PEOPLE).filter(person => presencePlaceKey(person.place) === placeKey)
  const roster = buildPresenceRoster({
    selfId: user?.id ?? null,
    // The viewer is here by looking at this: their own report need not have come back yet.
    here: user ? [{ id: user.id, name: user.name, email: user.email, image: getUserImage(user), avatarColor: personColorOf(user.avatarColor) }, ...here] : here,
    participants: wrote.people,
    agentParticipants: wrote.agents,
    members: members ?? NO_PEOPLE,
    memberAgents,
  })
  const row = rosterRowEntries(roster)
  // Nobody but the viewer is here or has written here: there is no one to show.
  if (row.length === 0) return null
  const groupOf = new Map(row.map(entry => [entry.key, entry.group]))
  const canInvite = isAdmin || canAdminAgent(agentSlug)

  return (
    <MemberRosterPopover
      users={NO_PEOPLE}
      variant="page"
      label={rosterSentence(roster)}
      rosterLabel={`People in this ${place.kind === 'dashboard' ? 'dashboard' : 'session'}`}
      className="px-1"
      contentClassName="w-[320px]"
      testIds={{ trigger: testId, count: `${testId}-count`, list: `${testId}-list` }}
      trigger={(
        <UserAvatarStack
          users={row.flatMap(entry => entry.type === 'person' ? [entry.person] : [])}
          agents={row.flatMap(entry => entry.type === 'agent' ? [entry.agent] : [])}
          maxFaces={5}
          size="md"
          kindOf={face => FACE_KIND[groupOf.get('userId' in face ? `user:${face.userId}` : `agent:${face.agentSlug}`) ?? 'tookPart']}
          overflowClassName="bg-[color-mix(in_srgb,hsl(var(--foreground))_10%,hsl(var(--background)))] text-foreground"
          overflowTestId={`${testId}-count`}
        />
      )}
    >
      <div className="max-h-[420px] overflow-y-auto">
        <Group title="Here now">
          {roster.here.map(entry => <EntryRow key={entry.key} entry={entry} place={place.kind} />)}
        </Group>
        {roster.tookPart.length > 0 && (
          <Group title="Took part">
            {roster.tookPart.map(entry => <EntryRow key={entry.key} entry={entry} place={place.kind} />)}
          </Group>
        )}
        {(roster.hasAccess.length > 0 || canInvite) && (
          <Group
            title="Has access"
            action={canInvite && (
              <AgentSharePopover
                agentSlug={agentSlug}
                agentName={agentName}
                trigger={(
                  <Button type="button" size="xs" variant="outline" className="h-6 px-2 text-[11px] [&_svg]:size-3" data-testid={`${testId}-invite`}>
                    <UserPlus aria-hidden="true" />
                    Invite
                  </Button>
                )}
              />
            )}
          >
            {roster.hasAccess.map(entry => <EntryRow key={entry.key} entry={entry} place={place.kind} />)}
          </Group>
        )}
      </div>
    </MemberRosterPopover>
  )
}

/** The rule the member stack uses: auth mode, and an agent a second person can open. */
function useIsShared(agentSlug: string): boolean {
  const { isAuthMode, agentMemberCount } = useUser()
  return isAuthMode && agentMemberCount(agentSlug) > 1
}

/**
 * The session header's row of faces: who is in this session now and who took
 * part in it, people and other agents. It shows only for an agent more than
 * one person can open, so a desktop or unshared agent's header is unchanged.
 * The session's own agent is never in it: its state already shows by the
 * composer.
 *
 * This is only the gate, as DashboardPresenceRow is. Everything that fetches or
 * ticks is in what it mounts, so a header that can never show the row
 * (desktop, an unshared agent) asks the server nothing and does not re-render
 * every minute.
 */
export function SessionPresenceRow({ agentSlug, agentName, sessionId }: {
  agentSlug: string
  agentName: string
  sessionId: string
}) {
  if (!useIsShared(agentSlug)) return null
  return <SharedSessionPresenceRow agentSlug={agentSlug} agentName={agentName} sessionId={sessionId} />
}

function SharedSessionPresenceRow({ agentSlug, agentName, sessionId }: {
  agentSlug: string
  agentName: string
  sessionId: string
}) {
  // The header already reads the session; this is the same cache entry.
  const { data: session } = useSession(sessionId, agentSlug)
  // "Last wrote 5m ago" keeps moving while the list is open. Here and not in
  // PresenceRow: a dashboard's list has no such line, so its header has no
  // reason to re-render every minute.
  useMinuteClock()
  const place = useMemo((): PresencePlace => ({ kind: 'session', sessionId }), [sessionId])
  if (!session) return null
  return (
    <PresenceRow
      agentSlug={agentSlug} agentName={agentName} place={place} testId="presence-row-session"
      wrote={{ people: session.participants ?? NO_PEOPLE, agents: session.agentParticipants ?? NO_PEOPLE }}
    />
  )
}

const NOBODY_WROTE = { people: NO_PEOPLE, agents: NO_PEOPLE }

/**
 * The dashboard header's row of faces: who has this dashboard open now. A
 * dashboard has no messages, so nobody "took part": the row is the people who
 * are here, and the list adds who has access.
 */
export function DashboardPresenceRow({ agentSlug, agentName, dashboardSlug }: {
  agentSlug: string
  agentName: string
  dashboardSlug: string
}) {
  const place = useMemo((): PresencePlace => ({ kind: 'dashboard', dashboardSlug }), [dashboardSlug])
  if (!useIsShared(agentSlug)) return null
  return <PresenceRow agentSlug={agentSlug} agentName={agentName} place={place} wrote={NOBODY_WROTE} testId="presence-row-dashboard" />
}
