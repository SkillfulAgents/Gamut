import { describe, expect, it } from 'vitest'
import type { ApiMessageOrBoundary } from '@shared/lib/types/api'
import { backgroundResult, scriptNotice, scriptStatus } from '@shared/lib/tools/request-script-run/script-job-message'
import { collectBackgroundTasks } from './background-tasks'

const at = (minute: number) => new Date(Date.UTC(2026, 10, 20, 10, minute)).toISOString()

function turn(minute: number, ...toolCalls: object[]): ApiMessageOrBoundary {
  return { type: 'assistant', id: `m${minute}`, content: { text: '' }, toolCalls, createdAt: at(minute) } as unknown as ApiMessageOrBoundary
}

describe('collectBackgroundTasks', () => {
  it('lists background commands and monitors, running from the runtime, with the output the agent read', () => {
    const { commands: tasks, running } = collectBackgroundTasks([
      turn(1, { id: 'a', name: 'Bash', input: { command: 'npm test' }, backgroundTaskId: 'bg1' }),
      turn(2, { id: 'b', name: 'Monitor', input: { description: 'watch the log' }, backgroundTaskId: 'mon1' }),
      turn(3, { id: 'c', name: 'TaskOutput', input: { task_id: 'bg1' }, result: 'tests passed' }),
      { type: 'monitor_event', id: 'e', taskId: 'mon1', description: null, events: ['line one'], status: null, endReason: null, createdAt: at(4) } as unknown as ApiMessageOrBoundary,
      turn(5, { id: 'd', name: 'Bash', input: { command: 'ls' } }),
    ], [{ taskId: 'mon1', startedAt: Date.parse(at(2)) }])

    expect(running[0]).toBe(tasks[0])
    expect(tasks.map(t => [t.taskId, t.isMonitor ? 'monitor' : 'command', t.running])).toEqual([['mon1', 'monitor', true], ['bg1', 'command', false]])
    expect(tasks.find(t => t.taskId === 'bg1')?.output).toBe('tests passed')
    expect(tasks.find(t => t.taskId === 'mon1')?.output).toBe('line one')
  })

  it('leaves background subagents and workflows to their own tabs, and adds tasks the transcript has not caught up with', () => {
    const { commands: tasks, running } = collectBackgroundTasks([], [
      { taskId: 'agent1', startedAt: 1, isSubagent: true },
      { taskId: 'wf1', startedAt: 2, isWorkflow: true },
      { taskId: 'bg9', startedAt: 3, description: 'sleep 60' },
    ])
    expect(running.map(task => task.taskId)).toEqual(['agent1', 'wf1', 'bg9'])
    expect(running[2]).toBe(tasks[0])
    expect(tasks.map(t => [t.taskId, t.running, t.detail])).toEqual([['bg9', true, 'sleep 60']])
  })
  it('lists scripts on the user\'s machine from their calls to their end, with the output the agent has read', () => {
    const run = 'mcp__user-input__request_script_run'
    const script = (id: string, minute: number, jobId: string) => turn(minute, {
      id, name: run, input: { script: `du ${id}`, explanation: 'Allow a scan?' },
      result: [{ type: 'text', text: backgroundResult({ jobId, movedAfterMs: 30_000, notified: true, fromSubagent: false, stdout: 'so far', stderr: '' }) }],
    })
    const said = (minute: number, text: string) => ({ type: 'user', id: `u${minute}`, content: { text }, toolCalls: [], createdAt: at(minute) }) as unknown as ApiMessageOrBoundary
    const { commands, running } = collectBackgroundTasks([
      script('a', 1, 'script_a'),
      script('b', 2, 'script_b'),
      script('c', 3, 'script_c'),
      turn(4, { id: 'd', name: run, input: { script: 'ls' }, result: 'Exit code: 0\n\nstdout:\nquick' }),
      turn(5, { id: 'e', name: 'mcp__user-input__get_host_script', input: { job_id: 'script_b' }, result: scriptStatus({ jobId: 'script_b', label: 'a scan', ranMs: 9_000, notified: true }, { stdout: 'more by now', stderr: '' }) }),
      // The agent stopped this one itself: no notice says so.
      turn(5.5, { id: 'f', name: 'mcp__user-input__stop_host_script', input: { job_id: 'script_c' }, result: scriptStatus({ jobId: 'script_c', label: 'a scan', ranMs: 9_000, ending: { exitCode: 'SIGTERM', ranMs: 9_000, stoppedBy: 'agent' }, notified: true }, { stdout: 'until then', stderr: '' }) }),
      said(6, scriptNotice('script_a', 'a scan', { exitCode: 3, ranMs: 60_000 }, { stdout: 'line 1\nline 2', stderr: 'broken' })),
      // Its call is not among the loaded messages.
      said(7, scriptNotice('script_old', 'an old scan', { exitCode: 0, ranMs: 60_000 })),
    ], [], [
      { id: 'script_b', kind: 'host-script', title: 'Script on your machine', waitingFor: '', detail: 'a scan', openedAt: at(2), stopEndsWork: true },
      { id: 'script_new', kind: 'host-script', title: 'Script on your machine', waitingFor: '', detail: 'a new scan', openedAt: at(8), stopEndsWork: true },
      { id: 'w1', kind: 'agent-session', title: 'helper', waitingFor: 'helper', openedAt: at(8), stopEndsWork: false },
    ])
    // The activity card lists them with the session's other waits.
    expect(running).toEqual([])
    expect(commands.map(({ taskId, detail, running, output, endReason }) => ({ taskId, detail, running, output, endReason }))).toEqual([
      { taskId: 'script_new', detail: 'a new scan', running: true, output: null, endReason: null },
      { taskId: 'script_old', detail: 'an old scan', running: false, output: null, endReason: null },
      { taskId: 'script_c', detail: 'du c', running: false, output: 'until then', endReason: 'Stopped' },
      { taskId: 'script_b', detail: 'du b', running: true, output: 'more by now', endReason: null },
      { taskId: 'script_a', detail: 'du a', running: false, output: 'line 1\nline 2\nbroken', endReason: 'Failed' },
    ])
  })

  it('recognizes the launch id in legacy Bash results and preserves output from a live task outside the loaded page', () => {
    const { commands: tasks } = collectBackgroundTasks([
      turn(1, { id: 'a', name: 'Bash', input: { command: 'ls' }, result: 'Command running in background with ID: old-1.' }),
      turn(2, { id: 'b', name: 'BashOutput', input: { bash_id: 'job' }, result: [{ type: 'text', text: 'ready' }] }),
    ], [{ taskId: 'job', startedAt: 10, description: 'npm test' }])

    expect(tasks.find(t => t.taskId === 'old-1')).toMatchObject({ detail: 'ls', running: false })
    expect(tasks.find(t => t.taskId === 'job')).toMatchObject({ output: 'ready', running: true })
  })

})
