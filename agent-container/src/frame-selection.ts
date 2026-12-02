/**
 * Which frame a session's CLI instance has selected, as the harness tracks
 * it: the path of `frame` targets from the top frame.
 *
 * A path, not the last target, because the CLI resolves `frame <selector>`
 * inside the frame selected before it, and `frame @ref` anywhere on the page
 * (both probed on 0.45): `frame #outer` then `frame iframe.x` selects the
 * iframe.x inside #outer, and replaying only `iframe.x` from the top frame
 * selects whichever iframe.x the top page has, or none (review of #2261).
 */
import { splitCommandArgs, frameTargetsOf } from './browser-command-args'

/** A target that names its frame by ref: resolved anywhere on the page. */
export function isFrameRef(target: string): boolean {
  return /^@?e\d+$/.test(target)
}

/** The frame target of a `frame` command that names exactly one; null for any other command. */
export function frameTargetOf(command: string[]): string | null {
  if (command[0]?.toLowerCase() !== 'frame') return null
  const targets = frameTargetsOf(command)
  return targets.length === 1 ? targets[0] : null
}

/** The path after a successful `frame <target>` from `path`: main empties it, a ref starts it again, a selector goes one frame deeper. */
export function nextFramePath(path: readonly string[], target: string): string[] {
  if (target === 'main') return []
  if (isFrameRef(target)) return [target]
  return [...path, target]
}

/** Whether two paths select the same frames. */
export function sameFramePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((target, i) => target === b[i])
}

/** The path as the agent reads it: each target, outermost first. */
export function describeFramePath(path: readonly string[]): string {
  return path.join(' › ')
}

type RunResult = { stdout: string; exitCode: number; warnings?: string[] }
type Run = (args: string[]) => Promise<RunResult>

/**
 * Run a `batch` whose commands select frames, in parts, so the path follows
 * what ran: each `frame` command on its own, the commands between it in
 * batches of their own, in order. The CLI's batch runs every command (unless
 * `--bail`) and prints a failure on stderr, after the other results, so which
 * selection failed cannot be read from one batch's output. The batch's
 * options go on every part; with `--bail` it stops at the first failure, as
 * the CLI does. Text results are separated by blank lines, as the CLI
 * separates them; `--json` arrays are joined into one.
 */
export async function runFrameBatch(
  path: readonly string[],
  batchArgs: string[],
  run: Run,
): Promise<{ result: RunResult; path: string[] }> {
  const options = batchArgs.slice(1).filter((arg) => arg.startsWith('-'))
  const commands = batchArgs.slice(1).filter((arg) => !arg.startsWith('-'))
  const bail = options.includes('--bail')
  const json = options.includes('--json')

  const parts: Array<{ commands: string[]; frameTarget: string | null }> = []
  let pending: string[] = []
  for (const command of commands) {
    const target = frameTargetOf(splitCommandArgs(command))
    if (target === null) {
      pending.push(command)
      continue
    }
    if (pending.length > 0) parts.push({ commands: pending, frameTarget: null })
    pending = []
    parts.push({ commands: [command], frameTarget: target })
  }
  if (pending.length > 0) parts.push({ commands: pending, frameTarget: null })

  let current = [...path]
  const outputs: string[] = []
  const warnings: string[] = []
  let exitCode = 0
  for (const part of parts) {
    const r = await run(['batch', ...options, ...part.commands])
    outputs.push(r.stdout)
    for (const w of r.warnings ?? []) if (!warnings.includes(w)) warnings.push(w)
    if (r.exitCode === 0 && part.frameTarget !== null) current = nextFramePath(current, part.frameTarget)
    if (r.exitCode !== 0) {
      if (exitCode === 0) exitCode = r.exitCode
      if (bail) break
    }
  }
  const stdout = json ? joinJsonResults(outputs, options.includes('--omit-command')) : outputs.map((o) => o.trim()).filter(Boolean).join('\n\n')
  return { result: { stdout, exitCode, ...(warnings.length > 0 && { warnings }) }, path: current }
}

/** The parts' `--json` arrays as one, each `index` (--omit-command) counted from the batch's start; the outputs as they are when one is not an array. */
function joinJsonResults(outputs: string[], reindex: boolean): string {
  const arrays: unknown[][] = []
  for (const out of outputs) {
    try {
      const parsed: unknown = JSON.parse(out)
      if (!Array.isArray(parsed)) return outputs.join('\n')
      arrays.push(parsed)
    } catch {
      return outputs.join('\n')
    }
  }
  let offset = 0
  const joined: unknown[] = []
  for (const array of arrays) {
    for (const item of array) {
      if (reindex && item && typeof item === 'object' && typeof (item as { index?: unknown }).index === 'number') {
        joined.push({ ...(item as object), index: (item as { index: number }).index + offset })
      } else {
        joined.push(item)
      }
    }
    offset += array.length
  }
  return JSON.stringify(joined)
}
