import { UserPlus } from 'lucide-react'
import type { ReactNode } from 'react'
import { AgentFace } from '@renderer/components/agents/agent-face'
import { AgentSharePopover } from '@renderer/components/agents/agent-share-popover'
import { MemberRosterPopover } from '@renderer/components/sharing/member-roster-popover'
import { Button } from '@renderer/components/ui/button'
import { UserAvatar } from '@renderer/components/ui/user-avatar'
import { AVATAR_FACE_KIND_CLASS, UserAvatarStack, type AvatarFaceKind } from '@renderer/components/ui/user-avatar-stack'
import { useUser } from '@renderer/context/user-context'
import { useAgentMemberAgents } from '@renderer/hooks/use-agent-member-agents'
import { useAgentMembers } from '@renderer/hooks/use-agent-members'
import { useSession } from '@renderer/hooks/use-sessions'
import {
  buildSessionRoster, rosterEntryName, rosterRowEntries, rosterSentence,
  type RosterEntry,
} from '@renderer/lib/presence-roster'

const NO_PEOPLE: never[] = []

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

function EntryRow({ entry, kind, detail }: { entry: RosterEntry; kind: AvatarFaceKind; detail: string }) {
  return (
    <li className="flex items-center gap-2 px-2 py-1.5">
      {entry.type === 'agent'
        ? <AgentFace agent={entry.agent} size={28} className={AVATAR_FACE_KIND_CLASS[kind]} />
        : <UserAvatar user={entry.person} size={28} className={AVATAR_FACE_KIND_CLASS[kind]} />}
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium">
          {rosterEntryName(entry)}
          {entry.type === 'person' && entry.isSelf && <span className="font-normal text-muted-foreground"> (you)</span>}
        </p>
        <p className="truncate text-[11px] text-muted-foreground">{detail}</p>
      </div>
      <span className="shrink-0 text-[11px] capitalize text-muted-foreground">{entry.type === 'agent' ? 'Agent' : entry.role}</span>
    </li>
  )
}

/**
 * The session header's row of faces: who took part in this session, people
 * and other agents, and the list it opens (Took part, Has access). It shows
 * only for an agent more than one person can open, the rule the member stack
 * uses, so a desktop or unshared agent's header is unchanged. The session's
 * own agent is never in it: its state already shows by the composer.
 */
export function SessionPresence({ agentSlug, agentName, sessionId }: {
  agentSlug: string
  agentName: string
  sessionId: string
}) {
  const { isAuthMode, isAdmin, canAdminAgent, agentMemberCount, user } = useUser()
  const shared = isAuthMode && agentMemberCount(agentSlug) > 1
  // The header already reads the session; this is the same cache entry.
  const { data: session } = useSession(shared ? sessionId : null, agentSlug)
  const { data: members } = useAgentMembers(agentSlug, shared)
  const memberAgents = useAgentMemberAgents(agentSlug)
  if (!shared || !session) return null

  const roster = buildSessionRoster({
    selfId: user?.id ?? null,
    participants: session.participants ?? NO_PEOPLE,
    agentParticipants: session.agentParticipants ?? NO_PEOPLE,
    members: members ?? NO_PEOPLE,
    memberAgents,
  })
  const row = rosterRowEntries(roster)
  // Nobody but the viewer has written here: there is no one to show.
  if (row.length === 0) return null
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
          users={row.flatMap(entry => entry.type === 'person' ? [entry.person] : [])}
          agents={row.flatMap(entry => entry.type === 'agent' ? [entry.agent] : [])}
          maxFaces={5}
          size="md"
          // Nobody is known to be here yet, so everyone who took part is away.
          kindOf={() => 'away'}
          overflowClassName="bg-[color-mix(in_srgb,hsl(var(--foreground))_10%,hsl(var(--background)))] text-foreground"
          overflowTestId="session-presence-count"
        />
      )}
    >
      <div className="max-h-[420px] overflow-y-auto">
        <Group title="Took part">
          {roster.tookPart.map(entry => (
            <EntryRow key={entry.key} entry={entry} kind="away" detail={entry.type === 'agent' ? 'Wrote in this session' : entry.person.email} />
          ))}
        </Group>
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
            {roster.hasAccess.map(entry => <EntryRow key={entry.key} entry={entry} kind="away" detail="Has not written here" />)}
          </Group>
        )}
      </div>
    </MemberRosterPopover>
  )
}
