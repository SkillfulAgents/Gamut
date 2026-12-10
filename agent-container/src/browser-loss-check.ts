/**
 * Deciding whether the browser went with the watch's connection
 * (browser-watch.ts), after it dropped or after a browser call failed while it
 * was down. server.ts supplies the browser and what to do; this decides.
 */
import type { BrowserLossCause } from './browser-loss'

/**
 * The browser being watched, as far as deciding its loss goes:
 * - `container`: the container's own Chrome; its endpoint on this machine says whether it runs;
 * - `cloud`: a provider's browser; the host asks the provider;
 * - `host-chrome`: Chrome on the user's computer; the host checks its process.
 */
export type WatchedBrowserKind = 'container' | 'cloud' | 'host-chrome'

/** When to look again after the connection dropped. The first look is at once: a browser that is gone says so. */
export const LOSS_RECHECK_DELAYS_MS = [0, 2_000, 5_000, 15_000]

export interface LossCheck {
  kind: WatchedBrowserKind
  /** Connect the watch again. True when the browser answered: it was the socket that went. */
  reconnect(): Promise<boolean>
  /** Whoever can tell says whether the browser is gone (see WatchedBrowserKind). */
  verdict(): Promise<'gone' | 'alive' | 'unknown'>
  /** Whether this is still the browser the check is about: not closed or replaced meanwhile. */
  current(): boolean
  /** Close the browser, and tell the sessions that were on it. */
  close(cause: BrowserLossCause): Promise<void>
  /** Leave the browser open after a check that settled nothing: the watch connects again before the next action. */
  leaveOpen(): void
  sleep(ms: number): Promise<unknown>
}

export type LossCheckOutcome = 'reconnected' | 'closed' | 'left-open' | 'stale'

export async function checkBrowserLoss(check: LossCheck): Promise<LossCheckOutcome> {
  for (const delay of LOSS_RECHECK_DELAYS_MS) {
    if (delay > 0) await check.sleep(delay)
    if (!check.current()) return 'stale'
    if (await check.reconnect()) return 'reconnected'
    if (!check.current()) return 'stale'
    const verdict = await check.verdict()
    if (!check.current()) return 'stale'
    if (verdict === 'gone') {
      await check.close(check.kind === 'cloud' ? 'ended' : 'exited')
      return 'closed'
    }
  }
  // Nobody answered for the whole span. A browser elsewhere that stays silent
  // is taken as gone, and a cloud session that may still run is released.
  // Chrome on the user's computer is not: only the host saying its process
  // exited closes it. Silence there more likely means the way to the host
  // failed, and closing would shut a Chrome the user may be looking at.
  if (check.kind === 'host-chrome') {
    check.leaveOpen()
    return 'left-open'
  }
  await check.close('unreachable')
  return 'closed'
}

/** Attaching a session to the browser that was already open, for attachToOpenBrowser. */
export interface OpenBrowserAttach<T> {
  /** Attach the session to the browser that is open now. */
  attach(): Promise<T>
  /** Settle whether the browser went away, as after a failed call. True when it was closed. */
  settleLoss(): Promise<boolean>
  /** Launch a new browser in place of the one that went. */
  launch(): Promise<void>
}

/**
 * Attach a session to the browser that was already open. A cloud session
 * that ended can take the watch's socket with it without its close arriving,
 * so the browser still looks open and the attach fails on it. A failed attach
 * settles whether the browser went; one that went is replaced, once.
 */
export async function attachToOpenBrowser<T>(steps: OpenBrowserAttach<T>): Promise<T> {
  try {
    return await steps.attach()
  } catch (error) {
    if (!(await steps.settleLoss())) throw error
  }
  await steps.launch()
  return steps.attach()
}
