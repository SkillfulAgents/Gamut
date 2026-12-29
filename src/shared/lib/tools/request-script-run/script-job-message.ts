/**
 * What the agent reads about a host script that runs in the background, and
 * what the app reads back from it in a transcript. Pure text: the host writes
 * it, the renderer parses it.
 */
import { SYSTEM_MESSAGE_PREFIX } from '@shared/lib/utils/system-message'

/** Names a background script in the app's lists. */
export const SCRIPT_TITLE = 'Script on your machine'

const PREFIX = `${SYSTEM_MESSAGE_PREFIX}Host script `
const LINE_BREAK = /\r\n|\r|\n|\u2028|\u2029/
const LABEL_LIMIT = 120
/** How much of each output stream a notice carries. get_host_script has the rest. */
const NOTICE_STDOUT_LIMIT = 8_000
const NOTICE_STDERR_LIMIT = 2_000

export interface ScriptStreams {
  stdout: string
  stderr: string
}

/** Who ended a script that did not end by itself. */
export type ScriptStopper = 'user' | 'agent' | 'quit'

export interface ScriptEnding {
  /** The exit status, the signal that ended it, or the spawn error's name. */
  exitCode: number | string
  ranMs: number
  stoppedBy?: ScriptStopper
}

/** What the script does, from the question its agent asked: "Allow a scan of the disk?" is "a scan of the disk". */
export function scriptLabel(explanation: string | undefined): string | undefined {
  const label = explanation?.replace(/\s+/g, ' ').trim().replace(/^allow\s+/i, '').replace(/\?+$/, '').trim().slice(0, LABEL_LIMIT).toWellFormed()
  return label || undefined
}

export function formatRanFor(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
  if (h > 0) return `${h}h ${m}m`
  return m > 0 ? `${m}m ${s}s` : `${s}s`
}

export function formatStreams({ stdout, stderr }: ScriptStreams): string {
  return [stdout && `stdout:\n${stdout}`, stderr && `stderr:\n${stderr}`].filter(Boolean).join('\n\n')
}

const joined = (...parts: string[]) => parts.filter(Boolean).join('\n\n')

/** The result of a call whose script goes on in the background. */
export function backgroundResult(job: ScriptStreams & {
  jobId: string
  /** How long the call waited for it. Absent when the agent asked for the background. */
  movedAfterMs?: number
  /** False when no wait could be opened: nothing will be told. */
  notified: boolean
  /** The caller is a subagent: the notice goes to the main conversation. */
  fromSubagent: boolean
}): string {
  const where = job.movedAfterMs === undefined
    ? `Running in the background as job ${job.jobId}.`
    : `Still running after ${job.movedAfterMs / 1000} seconds, so it moved to the background as job ${job.jobId}, where it keeps running.`
  const told = !job.notified
    ? 'This session will not be notified when it ends: check on it later with get_host_script. Do not run it again, that would start a second copy.'
    : job.fromSubagent
      ? 'The main conversation, not you, is notified when it ends, with its exit code and the end of its output: report the job id back.'
      : 'You will be notified in this session when it ends, with its exit code and the end of its output. Do not poll it or sleep while you wait.'
  return joined(`${where} ${told} get_host_script reads its output, stop_host_script stops it.`, formatStreams(job))
}

/** The job a call's result says its script runs as, when it went to the background, and what it had printed by then. */
export function parseBackgroundResult(result: string): { jobId: string; output: string | null } | null {
  const jobId = /^(?:Running in the background|Still running after [\d.]+ seconds, so it moved to the background) as job ([\w-]+)/.exec(result)?.[1]
  return jobId ? { jobId, output: afterFirstBlock(result) } : null
}

/** What get_host_script or stop_host_script said a script had printed. */
export function parseScriptStatus(result: string): { jobId: string; status: ParsedScriptNotice['status'] | null; output: string | null } | null {
  const [, jobId, detail] = /^Host script (?:"(?:[^"\\]|\\.)*" )?\(job ([\w-]+)\) (.+)/.exec(result) ?? []
  return jobId ? { jobId, status: endedAs(detail), output: afterFirstBlock(result) } : null
}

/** How the host's words say a script ended; null while it runs. */
function endedAs(detail: string): ParsedScriptNotice['status'] | null {
  const code = /^finished with exit code (\d+) after /.exec(detail)?.[1]
  if (code !== undefined) return code === '0' ? 'finished' : 'failed'
  if (detail === LOST) return 'lost'
  if (detail.startsWith('was stopped ')) return 'stopped'
  return detail.startsWith('was ended by ') ? 'failed' : null
}

/** Everything after the host's own words, which are the first block. Output on stdout alone needs no heading. */
function afterFirstBlock(text: string): string | null {
  const start = text.indexOf('\n\n')
  if (start === -1) return null
  const output = text.slice(start + 2).trimEnd()
  return (output.includes('\n\nstderr:\n') ? output : output.replace(/^stdout:\n/, '')) || null
}

function describeEnding({ exitCode, ranMs, stoppedBy }: ScriptEnding): string {
  const ran = formatRanFor(ranMs)
  switch (stoppedBy) {
    case 'user': return `was stopped by the user after ${ran}.`
    case 'agent': return `was stopped after ${ran}.`
    case 'quit': return `was stopped after ${ran}, because the app quit.`
    default: return typeof exitCode === 'number' ? `finished with exit code ${exitCode} after ${ran}.` : `was ended by ${exitCode} after ${ran}.`
  }
}

const LOST = 'was running when the app closed, so how it ended is not known. Check what it did before you run it again.'

function named(jobId: string, label: string | undefined): string {
  return `${label ? `${JSON.stringify(label)} ` : ''}(job ${jobId})`
}

/** get_host_script and stop_host_script: where the script stands, and its whole output. `ending` absent: it still runs. */
export function scriptStatus(
  { jobId, label, ranMs, ending, notified }: { jobId: string; label?: string; ranMs: number; ending?: ScriptEnding; notified: boolean },
  streams: ScriptStreams,
): string {
  const state = ending ? describeEnding(ending) : `is still running, after ${formatRanFor(ranMs)}.${notified ? ' You will be notified when it ends.' : ''}`
  return joined(`Host script ${named(jobId, label)} ${state}`, formatStreams(streams) || 'It has printed nothing.')
}

/** Without the part of a line a cut left at the start, unless that is all there is. */
function wholeLines(text: string): string {
  return text.slice(text.indexOf('\n') + 1).toWellFormed()
}

/** The end of one stream, each line quoted so nothing a script prints reads as the host's words. */
function quotedEnd(name: string, text: string, limit: number): string {
  const trimmed = text.trimEnd()
  if (!trimmed) return ''
  const cut = trimmed.length > limit
  const end = cut ? wholeLines(trimmed.slice(-limit)) : trimmed
  const heading = cut ? `The last ${end.length} of ${trimmed.length} characters of its ${name} (get_host_script reads all of it):` : `Its ${name}:`
  return `\n${heading}\n${end.split(LINE_BREAK).map((line) => `> ${line}`).join('\n')}`
}

/** What the session is told when its script is over. `ending` absent: the app closed without hearing how. */
export function scriptNotice(jobId: string, label: string | undefined, ending: ScriptEnding | undefined, streams: ScriptStreams = { stdout: '', stderr: '' }): string {
  return `${PREFIX}${named(jobId, label)} ${ending ? describeEnding(ending) : LOST}`
    + quotedEnd('stdout', streams.stdout, NOTICE_STDOUT_LIMIT)
    + quotedEnd('stderr', streams.stderr, NOTICE_STDERR_LIMIT)
}

export interface ParsedScriptNotice {
  jobId: string
  label?: string
  status: 'finished' | 'failed' | 'stopped' | 'lost'
  /** What the notice says of its output, unquoted; null when it printed nothing. */
  output: string | null
}

/** Read a notice back from a transcript; null when the text is not one. */
export function parseScriptNotice(text: string): ParsedScriptNotice | null {
  if (!text.startsWith(PREFIX)) return null
  const [header, ...rest] = text.slice(PREFIX.length).split('\n')
  const match = /^(?:("(?:[^"\\]|\\.)*") )?\(job ([\w-]+)\) (.+)$/.exec(header)
  if (!match) return null
  const [, labelJson, jobId, detail] = match
  const status = endedAs(detail)
  if (!status) return null
  const output = rest.filter((line) => line.startsWith('>')).map((line) => line.replace(/^> ?/, '')).join('\n')
  try {
    const label: unknown = labelJson === undefined ? undefined : JSON.parse(labelJson)
    return { jobId, ...(typeof label === 'string' ? { label } : {}), status, output: output || null }
  } catch {
    return null
  }
}
