/**
 * The scripts agents have running on this machine. The process is this
 * process's own, so the table is too: it is what this process can stop and
 * read. What must outlive it, that a session waits on a script, is a session
 * wait (`script-waits.ts`).
 */
import { randomUUID } from 'crypto'
import type { ScriptEnding, ScriptStopper, ScriptStreams } from '@shared/lib/tools/request-script-run/script-job-message'
import { startHostScript } from './script'
import type { ScriptProcess } from './script-process'

/** How many scripts that ended in the background, and whose end was told, keep their output to be read. */
const KEEP_ENDED = 20

export interface ScriptOwner {
  agentSlug: string
  sessionId: string
}

export interface ScriptJob extends ScriptOwner {
  readonly id: string
  /** The request_script_run call that started it. */
  readonly toolUseId: string
  readonly label?: string
  readonly startedAt: number
  /** Its call was answered while it ran. */
  inBackground: boolean
  /** The session waits on it, and will be told when it ends. */
  notified: boolean
  /** How it ended, once it has. */
  ending?: ScriptEnding
  /** Resolves once `ending` is set. */
  readonly ended: Promise<void>
  /** Called as it ends. */
  onEnd?: () => void
  output(): ScriptStreams
}

interface RunningJob extends ScriptJob {
  readonly process: ScriptProcess
  stoppedBy?: ScriptStopper
}

// Kept across a module reload in development: the processes survive it.
const globalForJobs = globalThis as unknown as { hostScriptJobs: Map<string, RunningJob> | undefined }
const jobs = globalForJobs.hostScriptJobs ?? new Map<string, RunningJob>()
if (process.env.NODE_ENV !== 'production') globalForJobs.hostScriptJobs = jobs

/** The scripts whose session, or agent, knows how they ended. By id: after a restart a notice goes for one this process never ran. */
const told = new Set<string>()

export function startScriptJob(script: ScriptOwner & { toolUseId: string; label?: string; script: string; scriptType: string }): ScriptJob {
  const running = startHostScript(script.script, script.scriptType)
  const startedAt = Date.now()
  const job: RunningJob = {
    id: `script_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
    agentSlug: script.agentSlug,
    sessionId: script.sessionId,
    toolUseId: script.toolUseId,
    label: script.label,
    startedAt,
    inBackground: false,
    notified: false,
    process: running,
    output: () => running.output(),
    ended: running.ended.then((exitCode) => {
      job.ending = { exitCode, ranMs: Date.now() - startedAt, ...(job.stoppedBy && { stoppedBy: job.stoppedBy }) }
      job.onEnd?.()
    }),
  }
  jobs.set(job.id, job)
  return job
}

export function findScriptJob(id: string, owner?: ScriptOwner): ScriptJob | undefined {
  const job = jobs.get(id)
  if (owner && (job?.agentSlug !== owner.agentSlug || job.sessionId !== owner.sessionId)) return undefined
  return job
}

/** The scripts still running: a call's, a session's, an agent's, or all of them. */
export function runningScriptJobs(of: Partial<ScriptOwner & { toolUseId: string }> = {}): ScriptJob[] {
  return [...jobs.values()].filter((job) => !job.ending
    && (of.agentSlug === undefined || job.agentSlug === of.agentSlug)
    && (of.sessionId === undefined || job.sessionId === of.sessionId)
    && (of.toolUseId === undefined || job.toolUseId === of.toolUseId))
}

/** Stops the script and everything it started. One that already ended keeps its ending. */
export async function stopScriptJob(id: string, by: ScriptStopper): Promise<void> {
  const job = jobs.get(id)
  if (!job || job.ending) return
  job.stoppedBy ??= by
  await job.process.stop()
  // One that cannot be killed is gone as far as anyone here can tell.
  job.ending ??= { exitCode: 'SIGKILL', ranMs: Date.now() - job.startedAt, stoppedBy: job.stoppedBy }
}

/** The call has the script's whole result: nobody will ask for it again. */
export function forgetScriptJob(id: string): void {
  jobs.delete(id)
}

export const wasScriptTold = (id: string): boolean => told.has(id)

/** Its end is known where it matters: from here on its output is kept only among the latest. */
export function markScriptTold(id: string): void {
  told.add(id)
  const endedAt = ({ startedAt, ending }: ScriptJob) => startedAt + ending!.ranMs
  const over = [...jobs.values()].filter((job) => job.ending && told.has(job.id)).sort((a, b) => endedAt(b) - endedAt(a))
  for (const job of over.slice(KEEP_ENDED)) jobs.delete(job.id)
}
