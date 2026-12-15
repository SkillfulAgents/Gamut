import { HomeResourceLevel } from '@renderer/components/agents/agent-home/home-resource-level'
import { memoryToneClass } from '@renderer/components/layout/resource-usage-hint'
import { useUser } from '@renderer/context/user-context'
import { useAgent } from '@renderer/hooks/use-agents'
import { useStopBackgroundTask } from '@renderer/hooks/use-messages'
import { RESOURCE_TRAY_POLL_MS, usagePercent, useResourceUsage } from '@renderer/hooks/use-resource-usage'
import type { AgentResourceUsage } from '@shared/lib/container/resource-usage-schema'
import { cn } from '@shared/lib/utils/cn'

const SWATCHES = ['bg-blue-500', 'bg-violet-500', 'bg-orange-500', 'bg-emerald-500', 'bg-pink-500', 'bg-cyan-500', 'bg-amber-500']
const OTHER_SWATCH = 'bg-neutral-400'
const MIB = 1024 * 1024

type Task = AgentResourceUsage['sessions'][number]['backgroundTasks'][number]

interface UsageRow {
  key: string
  label: string
  memoryBytes: number
  sessionId?: string
  tasks?: Task[]
}

/** 360 MB, 2.5 GB. */
export function formatMemoryBytes(bytes: number): string {
  const mib = bytes / MIB
  return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GB` : `${Math.round(mib)} MB`
}

/** Sessions, the browser and dashboards, largest first, then what no row holds. */
function usageRows(usage: AgentResourceUsage): UsageRow[] {
  const rows: UsageRow[] = [
    ...usage.sessions.map((session) => ({
      key: `session:${session.sessionId}`,
      label: session.name || 'Untitled session',
      memoryBytes: session.memoryBytes,
      sessionId: session.sessionId,
      tasks: session.backgroundTasks,
    })),
    ...(usage.browserBytes > 0 ? [{ key: 'browser', label: 'Browser', memoryBytes: usage.browserBytes }] : []),
    ...usage.dashboards.map((dashboard) => ({
      key: `dashboard:${dashboard.slug}`,
      label: `Dashboard: ${dashboard.slug}`,
      memoryBytes: dashboard.memoryBytes,
    })),
  ].sort((a, b) => b.memoryBytes - a.memoryBytes)
  const counted = rows.reduce((sum, row) => sum + row.memoryBytes, 0)
  return [...rows, { key: 'other', label: 'Other', memoryBytes: Math.max(0, usage.usedBytes - counted) }]
}

function taskLabel(task: Task): string {
  return task.description || task.subagentType || task.taskType || 'Background task'
}

function TaskRow({ agentSlug, sessionId, task }: { agentSlug: string; sessionId: string; task: Task }) {
  const stop = useStopBackgroundTask()
  return (
    <li className="flex items-center gap-2 py-0.5 text-xs text-muted-foreground" data-testid="resource-task">
      <span className="min-w-0 flex-1 truncate" title={taskLabel(task)}>{taskLabel(task)}</span>
      <button
        type="button"
        disabled={stop.isPending || stop.isSuccess}
        onClick={() => stop.mutate({ agentSlug, sessionId, taskId: task.taskId })}
        className="shrink-0 rounded-item border border-border px-2 py-0.5 text-foreground hover:bg-muted disabled:opacity-50"
      >
        {stop.isPending || stop.isSuccess ? 'Stopping…' : 'Stop'}
      </button>
    </li>
  )
}

function Row({ row, swatch, agentSlug, currentSessionId }: { row: UsageRow; swatch: string; agentSlug: string; currentSessionId: string }) {
  const other = row.key === 'other'
  const { sessionId, tasks = [] } = row
  return (
    <li data-testid="resource-row">
      <div className="flex items-center gap-3 py-1 text-sm">
        <span className={cn('h-2.5 w-2.5 shrink-0 rounded-[3px]', swatch)} aria-hidden />
        <span className={cn('min-w-0 flex-1 truncate', other ? 'text-muted-foreground' : 'text-foreground')} title={row.label}>
          {row.label}
          {sessionId === currentSessionId && <span className="text-xs text-muted-foreground"> · this chat</span>}
        </span>
        <span className="w-16 shrink-0 text-right tabular-nums text-muted-foreground">{formatMemoryBytes(row.memoryBytes)}</span>
      </div>
      {sessionId && tasks.length > 0 && (
        <ul className="mb-1 ml-5 border-l border-border/60 pl-3">
          {tasks.map((task) => <TaskRow key={task.taskId} agentSlug={agentSlug} sessionId={sessionId} task={task} />)}
        </ul>
      )}
    </li>
  )
}

/**
 * The drawer's Resources tab: the agent's memory in use against its limit,
 * what each session (with its background tasks), the browser and each
 * dashboard holds, and the agent's resource level for owners to change
 * (shown also without a reading, so an owner can restart from there).
 */
export function ResourcesTrayContent({ agentSlug, sessionId }: { agentSlug: string; sessionId: string }) {
  const { canUseAgent } = useUser()
  const { data: agent } = useAgent(agentSlug)
  const canRead = canUseAgent(agentSlug)
  const running = agent?.status === 'running'
  const query = useResourceUsage(agentSlug, canRead && running, RESOURCE_TRAY_POLL_MS)
  const usage = query.data

  let message: string | null = null
  if (!canRead) message = 'Resource usage requires permission to use this agent.'
  else if (!running) message = 'The agent is not running.'
  else if (query.isLoading) message = 'Loading resource usage…'
  else if (query.isError) message = 'Could not read resource usage.'
  else if (!usage) message = 'Restart the agent to see its resource usage.'

  const rows = usage ? usageRows(usage) : []
  const percent = usage ? usagePercent(usage) : 0
  const swatchOf = (row: UsageRow, index: number) => (row.key === 'other' ? OTHER_SWATCH : SWATCHES[index % SWATCHES.length])

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="resources-tray">
      <div className="flex min-h-0 flex-1 flex-col overflow-auto px-5 pb-6 pt-5">
        {message || !usage ? (
          <p className="text-sm text-muted-foreground" data-testid="resources-unavailable">{message}</p>
        ) : (
          <>
            <div className="flex items-baseline gap-2">
              <span className={cn('text-sm font-medium text-foreground', memoryToneClass(percent))} data-testid="resources-percent">
                {percent}% used
              </span>
              <span className="ml-auto text-sm tabular-nums text-muted-foreground">
                {formatMemoryBytes(usage.usedBytes)} / {formatMemoryBytes(usage.limitBytes)}
              </span>
            </div>
            <div className="mt-2 flex h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden>
              {rows.map((row, index) => (
                <span key={row.key} className={swatchOf(row, index)} style={{ width: `${(row.memoryBytes / Math.max(1, usage.limitBytes)) * 100}%` }} />
              ))}
            </div>
            <ul className="mt-4">
              {rows.map((row, index) => (
                <Row key={row.key} row={row} swatch={swatchOf(row, index)} agentSlug={agentSlug} currentSessionId={sessionId} />
              ))}
            </ul>
          </>
        )}
        <div className="-mx-4 mt-6 border-t border-border/60 pt-2 empty:hidden">
          <HomeResourceLevel agentSlug={agentSlug} />
        </div>
      </div>
    </div>
  )
}
