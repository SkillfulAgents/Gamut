import type { HostScriptOutput } from '@shared/lib/agent-actor/host-port'
import { startScriptProcess, type ScriptProcess } from './script-process'

/** How long a script may run. */
export const SCRIPT_TIMEOUT_MS = 30_000

/** Starts a script the user approved on this machine, with the interpreter for its type. */
export function startHostScript(script: string, scriptType: string): ScriptProcess {
  switch (scriptType) {
    // The whole script as one -e: osascript reads its line breaks, blank lines included, as they are.
    case 'applescript': return startScriptProcess('osascript', ['-e', script])
    case 'shell': return startScriptProcess('/bin/zsh', ['-c', script])
    default: return startScriptProcess('powershell.exe', ['-Command', script])
  }
}

/**
 * Run a script the user approved on this machine, with a 30-second limit. A
 * script that fails or times out still resolves: its exit code and output are
 * the result the agent reads. One that times out is stopped with everything it
 * started, and the result says so.
 */
export async function runHostScript(script: string, scriptType: string): Promise<HostScriptOutput> {
  const running = startHostScript(script, scriptType)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<'timed_out'>((resolve) => {
    timer = setTimeout(() => resolve('timed_out'), SCRIPT_TIMEOUT_MS)
  })
  const outcome = await Promise.race([running.ended, timedOut])
  clearTimeout(timer)
  if (outcome !== 'timed_out') return { exitCode: outcome, ...running.output() }
  await running.stop()
  return { exitCode: 'timed_out', timedOutAfterMs: SCRIPT_TIMEOUT_MS, ...running.output() }
}
