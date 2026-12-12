import { Close as PopoverClose } from '@radix-ui/react-popover'
import { useNavigate } from '@tanstack/react-router'
import { ArrowUpRight, UserPlus } from 'lucide-react'
import type { ReactNode } from 'react'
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
import {
  buildSessionRoster, rosterEntryName, rosterRowEntries, rosterSentence,
  type RosterEntry, type RosterGroup,
} from '@renderer/lib/presence-roster'

const NO_PEOPLE: never[] = []

/** How a face of each group is drawn: here in full color, everyone else as away. */
const FACE_KIND: Record<RosterGroup, AvatarFaceKind> = { here: 'here', tookPart: 'away', hasAccess: 'away' }
/** What a row says under the name when the person has no last message here. */
const NEVER_WROTE = 'Has not written here'
/** A waiting agent's line: that is why it is here, so it wins over when it last wrote. */
const WAITING = 'Waiting for an answer here'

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
function EntryRow({ entry }: { entry: RosterEntry }) {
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
        <span className="block truncate text-[11px] text-muted-foreground">{entry.type === 'agent' && entry.waiting ? WAITING : wrote ?? NEVER_WROTE}</span>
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
              data-testid={`session-presence-jump-${entry.key}`}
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
 * The session header's row of faces: who is in this session now (people who
 * have it open, and other agents waiting on its answer) and who took part in
 * it, people and other agents, and the list it opens (Here now, Took part,
 * Has access). It shows only for an agent more than one person can
 * open, the rule the member stack uses, so a desktop or unshared agent's
 * header is unchanged. The session's own agent is never in it: its state
 * already shows by the composer.
 *
 * This is only the gate. Everything that fetches or ticks is in the row it
 * mounts, so a header that can never show the row (desktop, an unshared
 * agent) asks the server nothing and does not re-render every minute.
 */
export function SessionPresence({ agentSlug, agentName, sessionId }: {
  agentSlug: string
  agentName: string
  sessionId: string
}) {
  const { isAuthMode, agentMemberCount } = useUser()
  if (!isAuthMode || agentMemberCount(agentSlug) <= 1) return null
  return <SessionPresenceRow agentSlug={agentSlug} agentName={agentName} sessionId={sessionId} />
}

function SessionPresenceRow({ agentSlug, agentName, sessionId }: {
  agentSlug: string
  agentName: string
  sessionId: string
}) {
  const { isAdmin, canAdminAgent, user } = useUser()
  // The header already reads the session; this is the same cache entry.
  const { data: session } = useSession(sessionId, agentSlug)
  const { data: members } = useAgentMembers(agentSlug)
  const memberAgents = useAgentMemberAgents(agentSlug)
  const { data: presence } = useAgentPresence(agentSlug)
  // "Last wrote 5m ago" keeps moving while the list is open.
  useMinuteClock()
  if (!session) return null

  const here = (presence ?? NO_PEOPLE).filter(person => person.place.kind === 'session' && person.place.sessionId === sessionId)
  const roster = buildSessionRoster({
    selfId: user?.id ?? null,
    // The viewer is here by looking at this: their own report need not have come back yet.
    here: user ? [{ id: user.id, name: user.name, email: user.email, image: getUserImage(user), avatarColor: personColorOf(user.avatarColor) }, ...here] : here,
    // Agents waiting on this session's answer are here too. Refetched when a
    // wait opens or closes: the feed's `session_updated` for this session.
    agentsHere: session.agentsHere ?? NO_PEOPLE,
    participants: session.participants ?? NO_PEOPLE,
    agentParticipants: session.agentParticipants ?? NO_PEOPLE,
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
      rosterLabel="People in this session"
      className="px-1"
      contentClassName="w-[320px]"
      testIds={{ trigger: 'session-presence', count: 'session-presence-count', list: 'session-presence-list' }}
      trigger={(
        <UserAvatarStack
          presentPeopleFirst
          users={row.flatMap(entry => entry.type === 'person' ? [entry.person] : [])}
          agents={row.flatMap(entry => entry.type === 'agent' ? [entry.agent] : [])}
          maxFaces={5}
          size="md"
          kindOf={face => FACE_KIND[groupOf.get('userId' in face ? `user:${face.userId}` : `agent:${face.agentSlug}`) ?? 'tookPart']}
          overflowClassName="bg-[color-mix(in_srgb,hsl(var(--foreground))_10%,hsl(var(--background)))] text-foreground"
          overflowTestId="session-presence-count"
        />
      )}
    >
      <div className="max-h-[420px] overflow-y-auto">
        <Group title="Here now">
          {roster.here.map(entry => <EntryRow key={entry.key} entry={entry} />)}
        </Group>
        {roster.tookPart.length > 0 && (
          <Group title="Took part">
            {roster.tookPart.map(entry => <EntryRow key={entry.key} entry={entry} />)}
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
                  <Button type="button" size="xs" variant="outline" className="h-6 px-2 text-[11px] [&_svg]:size-3" data-testid="session-presence-invite">
                    <UserPlus aria-hidden="true" />
                    Invite
                  </Button>
                )}
              />
            )}
          >
            {roster.hasAccess.map(entry => <EntryRow key={entry.key} entry={entry} />)}
          </Group>
        )}
      </div>
    </MemberRosterPopover>
  )
}
