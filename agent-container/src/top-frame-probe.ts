/**
 * The harness's own page reads — the status line, an action's before/after
 * observation, the reader, the scroll and wait probes — describe the
 * session's page: its top frame. They run through the CLI's `eval`, which
 * since agent-browser 0.45 runs in the frame the agent selected with
 * `frame <target>` (upstream #2738); at 0.41 it always ran on the top frame.
 *
 * So every probe checks where it ran. On the top frame it answers as before,
 * at no extra cost. Inside a frame it answers a marker instead, and the
 * caller steps out (`frame main`), reads, and selects the agent's frames again
 * (stepOutOfFrame). The agent's own `browser_eval` keeps the CLI's behavior.
 */

import { isFrameRef } from './frame-selection'

/** What a probe answers when it ran inside a frame rather than on the top page. */
export const IN_FRAME_MARKER = '__gamut_probe_in_frame__'

/**
 * `script` (an expression) for the top frame only: inside a frame it yields
 * IN_FRAME_MARKER instead of running. Comparing window objects is allowed
 * across origins, so this works in a cross-origin frame too.
 */
export function topFrameScript(script: string): string {
  return `(window.top !== window ? ${JSON.stringify(IN_FRAME_MARKER)} : (${script}))`
}

/** Whether a probe's output is the marker: it ran inside a frame. */
export function ranInFrame(stdout: string): boolean {
  return stdout.trim() === JSON.stringify(IN_FRAME_MARKER)
}

interface ProbeSession {
  /** The frames the agent selected, outermost first (frame-selection.ts); empty on the top frame. */
  framePath: string[]
  frameStep: Promise<void> | null
}

type Run = (args: string[]) => Promise<{ stdout: string; exitCode: number }>

/**
 * Run `script` on the top frame while the agent has a frame selected: step
 * out, read, and select the agent's frame again (atTopFrame).
 */
export function stepOutOfFrame(s: ProbeSession, script: string, run: Run): Promise<{ stdout: string; exitCode: number }> {
  return atTopFrame(s, run, () => run(['eval', topFrameScript(script)]))
}

/**
 * Do `work` on the top frame while the agent has a frame selected: step out
 * (`frame main`), work, and select the agent's frames again, one after
 * another (selectFramePath), holding the session's other commands
 * (`frameStep`, which execBrowser waits for) so none of them runs on the top
 * frame meanwhile. When stepping out fails, its answer stands in for the
 * work's. When the agent's frame cannot be selected again (it went away),
 * the session is left on the top frame and the path is cleared — what the
 * CLI does itself when a frame goes.
 */
export async function atTopFrame<T extends { stdout: string; exitCode: number }>(
  s: ProbeSession,
  run: Run,
  work: () => Promise<T>,
): Promise<T | { stdout: string; exitCode: number }> {
  while (s.frameStep) await s.frameStep
  let release = () => {}
  s.frameStep = new Promise<void>((resolve) => { release = resolve })
  try {
    const out = await run(['frame', 'main'])
    if (out.exitCode !== 0) return out
    const read = await work()
    if (s.framePath.length > 0) {
      if (!(await selectFramePath(s.framePath, run))) {
        console.log(`[Browser] Could not select the agent's frame again (${s.framePath.join(' › ')}); the session is on the top frame`)
        s.framePath = []
      }
    } else {
      console.log('[Browser] A probe ran inside a frame the harness did not know the agent selected; the session is now on the top frame')
    }
    return read
  } finally {
    s.frameStep = null
    release()
  }
}

/**
 * Select `path` from the top frame, one frame after another: a selector
 * resolves inside the frame before it, so the last target alone could select
 * another frame. A ref (only ever first: a ref starts a path) the CLI no
 * longer knows, because a snapshot inside a frame replaced its ref table
 * (0.44+ replaces it on every snapshot), comes back with a read of the page:
 * refs persist per element. True when every frame was selected; on false
 * the instance is on the top frame again, as the empty path says.
 */
export async function selectFramePath(path: readonly string[], run: Run): Promise<boolean> {
  const replay = async (): Promise<{ failed: { stdout: string; exitCode: number }; at: number } | null> => {
    for (let at = 0; at < path.length; at++) {
      const r = await run(['frame', path[at]])
      if (r.exitCode !== 0) return { failed: r, at }
    }
    return null
  }
  let miss = await replay()
  if (miss && miss.at === 0 && isFrameRef(path[0]) && /Unknown ref/.test(miss.failed.stdout)) {
    const restored = await run(['snapshot', '-i', '-c'])
    if (restored.exitCode === 0) miss = await replay()
  }
  // Part of the way down: back to the top frame.
  if (miss && miss.at > 0) await run(['frame', 'main'])
  return miss === null
}
