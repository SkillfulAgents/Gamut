import { useEffect, useMemo, useState } from 'react'
import { flushSync } from 'react-dom'
import { AlertCircle, ChevronDown, Loader2, Search } from 'lucide-react'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { PolicyDecisionDropdown } from '@renderer/components/ui/policy-decision-toggle'
import { Switch } from '@renderer/components/ui/switch'
import { IntegrationList, IntegrationRow } from '@renderer/components/connections/integration-row'
import { useUser } from '@renderer/context/user-context'
import { useChangeInboundXAgentPolicy, useInboundXAgentPolicies } from '@renderer/hooks/use-inbound-x-agent-policies'
import { startViewTransition } from '@renderer/lib/view-transition'
import type { InboundOperationPolicy, InboundPolicyCaller, InboundPolicyChange } from '@shared/lib/types/inbound-x-agent-policies-schema'

type Operation = InboundPolicyChange['operation']
type DecisionOrDefault = InboundPolicyChange['decision']

const changeKey = (callerSlug: string, operation: Operation) => `${operation}::${callerSlug}`

/** What a dropdown shows when the row names no decision: what applies without it. */
function inheritedOf(policy: InboundOperationPolicy) {
  const effective = policy.inheritedEffective === 'no-access' ? policy.inherited : policy.inheritedEffective
  return { inheritedValue: effective, inheritedLabel: 'inherited' }
}

/**
 * "Who can call this agent": every other agent's policy on this one, as a call
 * from it fares today, and the controls to change it from this agent's side.
 * A User of this agent can narrow a caller (switch it off, Review, Block);
 * letting one in further needs a User role on the caller too, as everywhere
 * else a connection is made.
 */
export function InboundPermissions({ agentSlug }: { agentSlug: string }) {
  const { isAuthMode, rolesReady, canUseAgent, canAccessAgent } = useUser()
  const canNarrow = !isAuthMode || (rolesReady && canUseAgent(agentSlug))
  const canView = canNarrow || (rolesReady && canAccessAgent(agentSlug))
  const policies = useInboundXAgentPolicies(agentSlug, canView)
  const change = useChangeInboundXAgentPolicy(agentSlug)
  const [filter, setFilter] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<Set<string>>(() => new Set())
  /** Optimistic connected state, so a switched row moves to its section at once. */
  const [connectOverrides, setConnectOverrides] = useState<Record<string, boolean>>({})

  useEffect(() => {
    setFilter('')
    setSearchOpen(false)
    setError(null)
    setPending(new Set())
    setConnectOverrides({})
  }, [agentSlug])

  const callers = useMemo(() => policies.data?.callers ?? [], [policies.data])
  const serverConnected = (caller: InboundPolicyCaller) => caller.invoke.effective === 'allow'

  // Drop overrides the server has caught up to.
  useEffect(() => {
    if (Object.keys(connectOverrides).length === 0) return
    const bySlug = new Map(callers.map((caller) => [caller.slug, caller]))
    setConnectOverrides((previous) => {
      const next = { ...previous }
      let changed = false
      for (const [slug, value] of Object.entries(previous)) {
        const caller = bySlug.get(slug)
        if (!caller || serverConnected(caller) === value) {
          delete next[slug]
          changed = true
        }
      }
      return changed ? next : previous
    })
  }, [callers, connectOverrides])

  const isConnected = (caller: InboundPolicyCaller) => connectOverrides[caller.slug] ?? serverConnected(caller)
  /** Whether this person can let the caller in further: a User of both agents. */
  const canWiden = (caller: InboundPolicyCaller) => canNarrow && (!isAuthMode || canUseAgent(caller.slug))

  const setOverride = (slug: string, value: boolean | null) => {
    startViewTransition(() => {
      flushSync(() => {
        setConnectOverrides((previous) => {
          const next = { ...previous }
          if (value === null) delete next[slug]
          else next[slug] = value
          return next
        })
      })
    })
  }

  const save = (caller: InboundPolicyCaller, operation: Operation, decision: DecisionOrDefault, connected?: boolean) => {
    const key = changeKey(caller.slug, operation)
    if (pending.has(key)) return
    setError(null)
    setPending((previous) => new Set(previous).add(key))
    if (connected !== undefined) setOverride(caller.slug, connected)
    change.mutate({ callerSlug: caller.slug, operation, decision }, {
      onError: (err) => {
        setError(err.message)
        if (connected !== undefined) setOverride(caller.slug, null)
      },
      onSettled: () => setPending((previous) => {
        const next = new Set(previous)
        next.delete(key)
        return next
      }),
    })
  }

  const handleToggle = (caller: InboundPolicyCaller, next: boolean) => {
    if (next) {
      save(caller, 'invoke', 'allow', true)
      return
    }
    // Off: remove its allow when nothing else would let it in, or pin Review
    // so its setting for all agents cannot leave it connected.
    const decision: DecisionOrDefault = caller.invoke.inheritedEffective !== 'allow' && caller.invoke.decision === 'allow'
      ? 'default'
      : 'review'
    save(caller, 'invoke', decision, false)
  }

  /** What this person may not pick on one operation's dropdown. */
  const lockedValues = (caller: InboundPolicyCaller, policy: InboundOperationPolicy): DecisionOrDefault[] =>
    canWiden(caller) ? [] : policy.decision === 'allow' ? ['allow'] : ['allow', 'default']

  const renderRow = (caller: InboundPolicyCaller) => {
    const connected = isConnected(caller)
    const switchPending = pending.has(changeKey(caller.slug, 'invoke'))
    const saving = switchPending || pending.has(changeKey(caller.slug, 'read'))
    const widen = canWiden(caller)
    const blocked = caller.invoke.effective === 'block'
    const asksForOwners = caller.invoke.decision === 'default' && caller.invoke.inherited === 'allow' && caller.invoke.inheritedEffective !== 'allow'
    const note = !canNarrow
      ? null
      : !widen
        ? `You need User access to ${caller.name} to let it in further.`
        : asksForOwners
          ? 'Allowed to message every agent, but its owners have no access to this one, so it asks.'
          : null
    return (
      <div key={caller.slug} data-testid={`inbound-policy-row-${caller.slug}`}>
        <IntegrationRow
          icon={null}
          name={caller.name}
          nameBadge={blocked ? (
            <span className="rounded px-1 py-0.5 font-medium bg-orange-100 text-orange-700 dark:bg-orange-950/60 dark:text-orange-400">
              Blocked
            </span>
          ) : undefined}
          subtitle={(
            <span className="flex min-w-0 flex-col">
              <span className="truncate font-mono">{caller.displaySlug}</span>
              {note && <span>{note}</span>}
            </span>
          )}
          viewTransitionName={`inbound-policy-${caller.slug}`}
          right={(
            <>
              {!switchPending && (
                <Popover>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      className="mr-3 flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground opacity-0 translate-x-1 transition-all duration-200 ease-out group-hover:opacity-100 group-hover:translate-x-0 focus-visible:opacity-100 focus-visible:translate-x-0 data-[state=open]:opacity-100 data-[state=open]:translate-x-0"
                      aria-label={`Permissions of ${caller.name} on this agent`}
                      data-testid={`inbound-permissions-trigger-${caller.slug}`}
                    >
                      Permissions
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent
                    align="end"
                    className="w-[27rem] max-w-[calc(100vw-2rem)] p-3 space-y-2.5"
                    onOpenAutoFocus={(e) => e.preventDefault()}
                    data-testid={`inbound-permissions-popover-${caller.slug}`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="whitespace-nowrap text-xs font-medium">Read sessions and files</span>
                      <PolicyDecisionDropdown
                        value={caller.read.decision}
                        {...inheritedOf(caller.read)}
                        className="w-60"
                        onChange={(next) => save(caller, 'read', next)}
                        disabled={!canNarrow || pending.has(changeKey(caller.slug, 'read'))}
                        disabledValues={lockedValues(caller, caller.read)}
                      />
                    </div>
                    {caller.read.effective === 'no-access' && (
                      <p className="text-[11px] text-muted-foreground" data-testid={`inbound-read-no-access-${caller.slug}`}>
                        Reading is refused today: no owner of {caller.name} can view this agent.
                      </p>
                    )}
                    <div className="flex items-center justify-between gap-3">
                      <span className="whitespace-nowrap text-xs font-medium">Send messages and files</span>
                      <PolicyDecisionDropdown
                        value={caller.invoke.decision}
                        {...inheritedOf(caller.invoke)}
                        className="w-60"
                        onChange={(next) => save(caller, 'invoke', next)}
                        disabled={!canNarrow || switchPending}
                        disabledValues={lockedValues(caller, caller.invoke)}
                      />
                    </div>
                    {saving && <div className="text-right text-[10px] text-muted-foreground">Saving…</div>}
                  </PopoverContent>
                </Popover>
              )}
              {switchPending ? (
                <Loader2
                  className="h-4 w-4 animate-spin text-muted-foreground"
                  aria-label="Saving connection change"
                  data-testid={`inbound-connect-pending-${caller.slug}`}
                />
              ) : (
                <Switch
                  checked={connected}
                  disabled={connected ? !canNarrow : !widen}
                  onCheckedChange={(next) => handleToggle(caller, next)}
                  aria-label={`${connected ? 'Disconnect' : 'Connect'} ${caller.name}`}
                  data-testid={`inbound-connect-switch-${caller.slug}`}
                />
              )}
            </>
          )}
        />
      </div>
    )
  }

  if (isAuthMode && !rolesReady) return <p className="text-sm text-muted-foreground">Checking permissions...</p>
  if (!canView) {
    return (
      <div className="rounded-card border bg-background px-6 py-10 text-center" data-testid="inbound-permissions-no-permission">
        <p className="text-sm font-medium">Agent access required</p>
        <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">
          This agent must be shared with you to see who can call it.
        </p>
      </div>
    )
  }
  if (policies.isLoading) {
    return (
      <div className="flex items-center justify-center py-8">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    )
  }
  if (policies.isError) {
    return <p className="text-sm text-destructive">{policies.error.message}</p>
  }

  const matches = (caller: InboundPolicyCaller) => !filter
    || caller.name.toLowerCase().includes(filter.toLowerCase())
    || caller.displaySlug.toLowerCase().includes(filter.toLowerCase())
  const shown = callers.filter(matches)
  const connected = shown.filter(isConnected)
  const others = shown.filter((caller) => !isConnected(caller))

  return (
    <div className="space-y-6" data-testid="inbound-permissions">
      {error && (
        <div className="flex items-center gap-2 rounded-item bg-amber-50 px-2 py-1.5 text-xs text-amber-700 dark:bg-amber-950/50 dark:text-amber-400" role="alert">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          {error}
        </div>
      )}
      {!canNarrow && (
        <p className="text-xs text-muted-foreground">You need User access to this agent to change who can call it.</p>
      )}
      {callers.length === 0 ? (
        <p className="text-sm text-muted-foreground">No other agents can reach this agent.</p>
      ) : (
        <>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 px-1">
              <p className="text-[11px] uppercase tracking-wider font-medium text-muted-foreground">
                Can call without asking
              </p>
              {searchOpen ? (
                <div className="relative w-44 max-w-full">
                  <Search className="absolute left-1.5 top-1/2 -translate-y-1/2 h-3 w-3 text-muted-foreground" />
                  <Input
                    autoFocus
                    placeholder="Filter agents..."
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    onBlur={() => { if (!filter.trim()) setSearchOpen(false) }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        setFilter('')
                        setSearchOpen(false)
                      }
                    }}
                    className="h-6 text-xs pl-6"
                  />
                </div>
              ) : (
                <Button
                  variant="ghost"
                  size="xs"
                  className="h-6 w-6 px-0 text-muted-foreground"
                  aria-label="Search agents"
                  data-testid="inbound-search-toggle"
                  onClick={() => setSearchOpen(true)}
                >
                  <Search className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
            {connected.length > 0 ? (
              <IntegrationList>{connected.map(renderRow)}</IntegrationList>
            ) : (
              <div className="rounded-card border border-dashed bg-background px-4 py-6 text-center">
                <p className="text-xs text-muted-foreground">
                  {filter ? 'No connected agents match the filter.' : 'No agent can call this one without asking.'}
                </p>
              </div>
            )}
          </div>
          {others.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-[11px] uppercase tracking-wider font-medium text-muted-foreground px-1">
                Asks first, or blocked
              </p>
              <IntegrationList>{others.map(renderRow)}</IntegrationList>
            </div>
          )}
        </>
      )}
    </div>
  )
}
