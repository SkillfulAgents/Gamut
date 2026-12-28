import type { ApiMessageOrBoundary, ApiSessionWait } from '@shared/lib/types/api'
import { requestScriptRunDef } from '@shared/lib/tools/request-script-run/definition'
import { parseBackgroundResult, parseScriptNotice, parseScriptStatus, SCRIPT_TITLE, type ParsedScriptNotice } from '@shared/lib/tools/request-script-run/script-job-message'
import { backgroundCommandId, backgroundToolResultText, labelBackgroundTasks, type BackgroundTaskRef, type LabeledBackgroundTask } from '@renderer/lib/background-task-label'

export interface BackgroundTaskEntry extends LabeledBackgroundTask {
  running: boolean
  /** The latest output the agent read back (TaskOutput), or a monitor's events. */
  output: string | null
  /** How a monitor or a script ended, when it has. */
  endReason: string | null
  /** It runs on the user's machine, not in the agent's container. */
  isScript?: boolean
}

const RUN_SCRIPT_TOOL = 'mcp__user-input__request_script_run'
const SCRIPT_STATUS_TOOLS = new Set(['mcp__user-input__get_host_script', 'mcp__user-input__stop_host_script'])
const SCRIPT_END_REASONS: Record<ParsedScriptNotice['status'], string | null> = { finished: null, failed: 'Failed', stopped: 'Stopped', lost: 'Result unavailable' }

/**
 * The scripts the agent left running on the user's machine, by job id: the
 * calls that started them, what the agent has read of their output, how they
 * ended. A script runs while the session waits on it.
 */
function collectScripts(messages: ApiMessageOrBoundary[] | undefined, waits: readonly ApiSessionWait[]): BackgroundTaskEntry[] {
  const scripts = new Map<string, BackgroundTaskEntry>()
  const entry = (jobId: string, startedAt: number, detail: string | null): BackgroundTaskEntry => {
    const known = scripts.get(jobId)
    if (known) return known
    const added = { taskId: jobId, startedAt, title: SCRIPT_TITLE, detail, isScript: true, running: false, output: null, endReason: null }
    scripts.set(jobId, added)
    return added
  }
  for (const message of messages ?? []) {
    if (message.type !== 'assistant' && message.type !== 'user') continue
    const at = new Date(message.createdAt).getTime()
    const notice = message.type === 'user' ? parseScriptNotice(message.content.text) : null
    if (notice) {
      const script = entry(notice.jobId, at, notice.label ?? null)
      script.endReason = SCRIPT_END_REASONS[notice.status]
      script.output = notice.output ?? script.output
    }
    for (const call of message.toolCalls ?? []) {
      const started = call.name === RUN_SCRIPT_TOOL
      if (call.isError || !(started || SCRIPT_STATUS_TOOLS.has(call.name))) continue
      const text = backgroundToolResultText(call.result)
      const said = started ? null : parseScriptStatus(text)
      const read = started ? parseBackgroundResult(text) : said
      if (!read) continue
      const script = entry(read.jobId, at, started ? requestScriptRunDef.parseInput(call.input).script ?? null : null)
      script.output = read.output ?? script.output
      if (said?.status) script.endReason = SCRIPT_END_REASONS[said.status]
    }
  }
  for (const wait of waits) {
    if (wait.kind !== 'host-script') continue
    const script = entry(wait.id, Date.parse(wait.openedAt), wait.detail ?? null)
    script.running = true
    script.startedAt = Date.parse(wait.openedAt)
  }
  return [...scripts.values()]
}

/** Reconcile the commands, monitors and scripts in the transcript with the runtime's active task ids and the session's waits. */
export function collectBackgroundTasks(
  messages: ApiMessageOrBoundary[] | undefined,
  live: readonly BackgroundTaskRef[],
  waits: readonly ApiSessionWait[] = [],
) {
  const tasks = new Map<string, BackgroundTaskRef>()
  const outputs = new Map<string, string>()
  const monitors = new Map<string, { events: string[]; endReason: string | null }>()

  for (const message of messages ?? []) {
    if (message.type === 'monitor_event') {
      const { taskId } = message
      const monitor = monitors.get(taskId) ?? { events: [], endReason: null }
      monitor.events.push(...message.events)
      if (message.endReason) monitor.endReason = message.endReason
      monitors.set(taskId, monitor)
      if (!tasks.has(taskId)) {
        tasks.set(taskId, { taskId, startedAt: new Date(message.createdAt).getTime(), taskType: 'monitor_event', description: message.description ?? undefined })
      }
      continue
    }
    if (message.type !== 'assistant' && message.type !== 'user') continue
    for (const call of message.toolCalls ?? []) {
      if (call.isError) continue
      if (call.name === 'Bash' || call.name === 'Monitor') {
        const taskId = call.name === 'Bash' ? backgroundCommandId(call) : call.backgroundTaskId
        if (taskId) tasks.set(taskId, { taskId, startedAt: new Date(message.createdAt).getTime() })
      } else if (call.name === 'TaskOutput' || call.name === 'BashOutput') {
        const taskId = call.name === 'TaskOutput' ? call.input.task_id : call.input.bash_id ?? call.input.shell_id
        const text = backgroundToolResultText(call.result)
        if (typeof taskId === 'string' && text) outputs.set(taskId, text)
      }
    }
  }

  const runningIds = new Set<string>()
  for (const task of live) {
    runningIds.add(task.taskId)
    tasks.set(task.taskId, task)
  }

  const entries = labelBackgroundTasks([...tasks.values()], messages).map((task): BackgroundTaskEntry => {
    const monitor = monitors.get(task.taskId)
    return {
      ...task,
      title: monitor ? 'Monitor' : task.title,
      isMonitor: !!(task.isMonitor || monitor),
      running: runningIds.has(task.taskId),
      output: monitor?.events.join('\n') || outputs.get(task.taskId) || null,
      endReason: monitor?.endReason ?? null,
    }
  })
  const byId = new Map(entries.map(task => [task.taskId, task]))
  return {
    /** The runtime's own tasks. What the session waits on is listed with its waits. */
    running: live.map(task => byId.get(task.taskId)!),
    commands: [...entries.filter(task => !task.isSubagent && !task.isWorkflow), ...collectScripts(messages, waits)].sort((a, b) => b.startedAt - a.startedAt),
  }
}
