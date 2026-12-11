import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { agents } from '@shared/lib/agent-actor'
import { appState, defineNamespace, reduceRecord, type RecordChange } from '@shared/lib/app-state'
import { Task, taskManager, type TaskContext, type TaskResult } from '@shared/lib/background-work'
import { getSettings } from '@shared/lib/config/settings'
import { rememberSignInIdentity } from './held-values'
import { heldSessionVersion, markSessionHeld, readAccountSession, saveAccountSession } from './session-service'
import { registrableDomain, usernameKey } from './site'
import { BROWSER_TYPES, sessionBundleSchema, type BrowserType } from './vault-schemas'
import { isAccountGranted, recordAccountUse, type VaultAccount } from './vault-service'

/**
 * The host's side of saved sessions (the container's browser-session.ts
 * reads and writes them in the browser):
 *
 * - Restore: on the first page of a sign-in, an account the agent names (or
 *   the user picks in the card) signs in with a session saved from an
 *   earlier sign-in, in place of its values, unless the agent's browser
 *   already held that capture (then it did not sign the agent in, and the
 *   values fill).
 * - Capture: the site's state (cookies and storage) is read just before a
 *   sign-in step goes in, then watched for three minutes, from a first look
 *   right after it. A change is saved to the step's account at once when
 *   the site held still before it (a sign-in landing) or holds still after
 *   it; while it keeps changing (a cookie rewritten on every page), at most
 *   once a minute; and a last time when the watch ends. A phone prompt
 *   approved, a passkey in the owner's hands, a provider's redirect landing
 *   back, a token the app stores all complete a sign-in without another
 *   call.
 *
 * Anything that may change who is signed in ends a watch. Every sign-in step
 * and restore ends all the others in the agent's browser (sites share
 * cookies through a parent domain, a sign-in lands on another site), but for
 * the sign-ins it is the provider step of. While the user has the browser
 * (a hand-over, a sign-in card), a watch does not look: their finishing it
 * goes on with the sign-in for the account's owner and ends it for anyone
 * else. The browser closing, opening again or changing hands ends it too.
 *
 * What a restore puts in is not watched: a session saved again for every
 * cookie a site rewrites on each page would go round between agents.
 *
 * The sign-ins watched or remembered in an agent's browser are one record in
 * AppState, and each look of a watch is one run of a task. So any process can
 * start or end a watch, and a watch does not end with the process that
 * started it.
 */

const browserStatusSchema = z.object({
  active: z.boolean(),
  /** The sessions using the agent's browser. */
  sessionIds: z.array(z.string()),
  location: z.enum(['host', 'container']).nullable(),
  generation: z.number().optional(),
}).loose()

/** The browser a session holds open: its type (sessions are kept by it), and which opening of it this is. */
interface SessionBrowser {
  type: BrowserType
  generation: number | null
}

/** The browser the session holds open; null when it holds none. */
async function browserOf(agentSlug: string, sessionId: string): Promise<SessionBrowser | null> {
  const response = await (await agents.require(agentSlug)).container.fetch('/browser/status')
  if (!response.ok) return null
  const status = browserStatusSchema.safeParse(await response.json().catch(() => null))
  if (!status.success || !status.data.active || !status.data.sessionIds.includes(sessionId)) return null
  const type = status.data.location === 'container' ? 'container' : status.data.location === 'host' ? (await getSettings()).app?.hostBrowserProvider ?? null : null
  return type ? { type, generation: status.data.generation ?? null } : null
}

type SessionAccount = Pick<VaultAccount, 'id' | 'site' | 'origin' | 'ownerId' | 'via'>

/** A sign-in step about to go into the agent's browser: on a site, for a username (or no one), with a saved account or not. */
export interface SignInStep {
  site: string
  username: string | null
  accountId: string | null
}

/** Where a sign-in's session is read: the account's site, and the origin of its sign-in page. */
export interface SessionScope {
  site: string
  origin: string
}

// ── Restore ────────────────────────────────────────────────────────────────

/** How a restore ended, for the agent's tool result (the container's loginSessionReportSchema). */
export type SessionResolution = {
  type: 'session'
  site: string
  username: string
  restored: boolean
  changed?: boolean
  cleared?: boolean
  observation?: Record<string, unknown>
}

const restoredSchema = z.object({
  restored: z.literal(true),
  observation: z.record(z.string(), z.unknown()).optional(),
}).loose()
const restoreFailureSchema = z.object({ touched: z.boolean(), changed: z.boolean(), cleared: z.boolean() }).loose()

/**
 * Sign the agent in with the account's saved session instead of its values,
 * when it has one for this browser that the browser has not held. Null: go
 * on and fill (no such session, or the restore failed before it moved the
 * page). A restore that moved the page counts as tried either way: the same
 * capture never goes in twice, so the agent's next call fills.
 *
 * `picked`: the user picked the account in the card. Their use, in the audit
 * log; and a pick that grants the account grants it once the restore moved
 * the page, before the browser is marked as holding it (the mark is on the
 * grant). A restore that moved nothing grants nothing: the fill decides.
 */
export async function restoreSavedSession(input: {
  agentSlug: string
  sessionId: string
  account: VaultAccount
  picked?: { userId: string | null; grant?: () => Promise<void> }
}): Promise<SessionResolution | null> {
  const { agentSlug, sessionId, account, picked } = input
  try {
    const browser = await browserOf(agentSlug, sessionId)
    if (!browser) return null
    const saved = await readAccountSession(account, browser.type, { unlessVersion: await heldSessionVersion(agentSlug, account.id) })
    if (!saved) return null
    // Whatever comes of it, what the browser holds is no longer a sign-in being watched.
    await beginSignInStep(agentSlug, { site: account.site, username: account.username, accountId: account.id })
    const response = await (await agents.require(agentSlug)).container.fetch('/browser/session/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, site: account.site, origin: account.origin, bundle: saved.bundle }),
    })
    const data: unknown = await response.json().catch(() => null)
    const restored = response.ok ? restoredSchema.safeParse(data) : null
    const result = { type: 'session' as const, site: account.site, username: account.username }
    if (restored?.success) {
      // The session's last step on the site: this account's (restoresHere, and whether a step after it is watched).
      await rememberSignInIdentity(agentSlug, sessionId, account.site, account.username)
      await picked?.grant?.()
      await markSessionHeld({ agentSlug, account, version: saved.version })
      await recordAccountUse({
        agentSlug,
        accountId: account.id,
        sessionId,
        ...(picked ? { userId: picked.userId } : {}),
        password: false,
        by: picked ? 'user' : 'vault',
        session: true,
      })
      return { ...result, restored: true, ...(restored.data.observation ? { observation: restored.data.observation } : {}) }
    }
    // Failed before it moved the page: as if never tried. After: tried, whatever it left.
    const failure = restoreFailureSchema.safeParse(data)
    if (!failure.success || !failure.data.touched) return null
    await picked?.grant?.()
    await markSessionHeld({ agentSlug, account, version: saved.version })
    return { ...result, restored: false, changed: failure.data.changed, cleared: failure.data.cleared }
  } catch (error) {
    console.error('[browser-vault] Restoring a saved session failed:', error instanceof Error ? error.message : error)
    return null
  }
}

// ── Capture ────────────────────────────────────────────────────────────────

const WATCH_MS = 3 * 60_000
/** The first look after a step: the page has moved on by then, and the agent has not closed the browser yet. */
const FIRST_LOOK_MS = 2_000
const POLL_MS = 15_000
/** Saved at most this often while the site keeps changing (a site that rewrites a cookie on every page): the last state is saved when the watch ends. */
const SAVE_EVERY_MS = 60_000
/** How long a sign-in step's account is remembered for a hand-over that finishes it (as held values are kept). */
const SIGN_IN_MEMORY_MS = 30 * 60_000
const SESSION_WATCH_TASK = 'browser-vault.session-watch'

const captureResponseSchema = z.object({ hash: z.string(), bundle: sessionBundleSchema.optional() }).loose()

/** The site's state just before a sign-in step went in: a capture is the step's only once it differs. */
export interface SignInBaseline {
  browserType: BrowserType
  /** The opening of the browser it was read in (/browser/status): a browser opened again since holds none of the step. */
  generation: number | null
  scope: SessionScope
  hash: string
}

/** A sign-in being watched, or remembered for a hand-over: whose it is, where, and the state last seen as the account's. */
const signInSchema = z.object({
  sessionId: z.string(),
  account: z.object({
    id: z.string(),
    site: z.string(),
    origin: z.string(),
    ownerId: z.string().nullable(),
    via: z.object({ id: z.string(), site: z.string(), username: z.string(), label: z.string().nullable() }).nullable(),
  }),
  browserType: z.enum(BROWSER_TYPES),
  generation: z.number().nullable(),
  scope: z.object({ site: z.string(), origin: z.string() }),
  /** The site's state before the step, or as last saved: a capture is saved only when it differs. */
  hash: z.string(),
})
type SignIn = z.infer<typeof signInSchema>

const watchSchema = signInSchema.extend({
  /** New for each watch: a look goes on only while the watch is still its own. */
  id: z.string(),
  until: z.number(),
  savedAt: z.number().nullable(),
  /** The fingerprint the last look saw, and whether it differed from what was saved then. */
  lastLook: z.object({ hash: z.string(), changed: z.boolean() }),
})
type Watch = z.infer<typeof watchSchema>

const signInsSchema = z.object({
  /** One per session and site. */
  watches: z.array(watchSchema),
  /** Each session's last sign-in, for a hand-over that finishes it. */
  last: z.array(signInSchema.extend({ at: z.number() })),
})
type SignIns = z.infer<typeof signInsSchema>

/** `vault:sign-ins:{agentSlug}`: the sign-ins watched or remembered in one agent's browser. Kept as long as a last sign-in is. */
const signIns = defineNamespace({
  name: 'vault:sign-ins',
  consistency: 'strong',
  schema: signInsSchema,
  expiry: { ttlMs: SIGN_IN_MEMORY_MS, onUpdate: 'reset' },
})

/** Changes the agent's sign-ins, from what is stored now. `decide` returns none to leave them as they are. */
function changeSignIns(agentSlug: string, decide: (current: SignIns) => SignIns | null): Promise<void> {
  return reduceRecord(signIns.key(agentSlug), (current) => {
    const next = decide(current ?? { watches: [], last: [] })
    if (!next) return { result: undefined }
    return { result: undefined, value: next.watches.length > 0 || next.last.length > 0 ? next : null }
  })
}

/** Ends the agent's sign-ins that `ends` names: their watches stop, and a hand-over no longer finishes them. */
function endSignIns(agentSlug: string, ends: (signIn: SignIn) => boolean): Promise<void> {
  return changeSignIns(agentSlug, (current) => {
    const watches = current.watches.filter((watch) => !ends(watch))
    const last = current.last.filter((signIn) => !ends(signIn))
    return watches.length === current.watches.length && last.length === current.last.length ? null : { watches, last }
  })
}

async function capture(agentSlug: string, body: Record<string, unknown>): Promise<Response> {
  return (await agents.require(agentSlug)).container.fetch('/browser/session/capture', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/**
 * The site's state as a sign-in step is about to go in (or a provider to be
 * named), for a watch after it to compare with. Null when there is nothing
 * to watch: the session holds no browser, or the site cannot be read.
 */
export async function sessionBaseline(input: { agentSlug: string; sessionId: string; scope: SessionScope }): Promise<SignInBaseline | null> {
  const { agentSlug, sessionId, scope } = input
  try {
    const browser = await browserOf(agentSlug, sessionId)
    if (!browser) return null
    const response = await capture(agentSlug, { sessionId, site: scope.site, origin: scope.origin, peek: true })
    if (!response.ok) return null
    const { hash } = captureResponseSchema.parse(await response.json())
    return { browserType: browser.type, generation: browser.generation, scope, hash }
  } catch (error) {
    console.error('[browser-vault] Reading a site before a sign-in step failed:', error instanceof Error ? error.message : error)
    return null
  }
}

/** The sign-ins with a watch `id` on the sign-in, in place of a watch on the same session and site. `remember`: it is the session's last sign-in step. */
function withWatch(current: SignIns, signIn: SignIn, id: string, remember: boolean): SignIns {
  const now = Date.now()
  const { sessionId, scope } = signIn
  const watch: Watch = { ...signIn, id, until: now + WATCH_MS, savedAt: null, lastLook: { hash: signIn.hash, changed: false } }
  return {
    watches: [...current.watches.filter((other) => other.sessionId !== sessionId || other.scope.site !== scope.site), watch],
    last: remember
      ? [...current.last.filter((other) => other.sessionId !== sessionId && now - other.at <= SIGN_IN_MEMORY_MS), { ...signIn, at: now }]
      : current.last,
  }
}

function scheduleLook(agentSlug: string, signIn: SignIn, id: string, firstLookMs: number): Promise<void> {
  return taskManager().at(Date.now() + firstLookMs, `${SESSION_WATCH_TASK}:${agentSlug}:${signIn.sessionId}:${signIn.scope.site}`, {
    taskType: SESSION_WATCH_TASK,
    payload: { agentSlug, id },
  })
}

/** Watch the sign-in from its first look, in place of a watch on the same session and site. `remember`: it is the session's last sign-in step. */
async function startWatch(agentSlug: string, signIn: SignIn, firstLookMs: number, remember: boolean): Promise<void> {
  const id = randomUUID()
  await changeSignIns(agentSlug, (current) => withWatch(current, signIn, id, remember))
  await scheduleLook(agentSlug, signIn, id, firstLookMs)
}

/**
 * A sign-in step for the account went into its site (or a provider was
 * named for it): watch the site from the state before the step, and save
 * the account's session once it differs. Without a baseline (the site could
 * not be read before), nothing of this sign-in is saved, and a watch for an
 * earlier step on the site ends.
 */
export async function watchSignIn(input: { agentSlug: string; sessionId: string; account: SessionAccount; baseline: SignInBaseline | null }): Promise<void> {
  const { agentSlug, sessionId, account, baseline } = input
  if (!baseline || baseline.scope.site !== account.site) {
    // What is on the site is no longer the last sign-in step's.
    await endSignIns(agentSlug, (signIn) => signIn.sessionId === sessionId && signIn.scope.site === account.site)
    return
  }
  const { id, site, origin, ownerId, via } = account
  await startWatch(agentSlug, {
    sessionId,
    account: { id, site, origin, ownerId, via: via ? { id: via.id, site: via.site, username: via.username, label: via.label } : null },
    browserType: baseline.browserType,
    generation: baseline.generation,
    scope: { site: baseline.scope.site, origin: baseline.scope.origin },
    hash: baseline.hash,
  }, FIRST_LOOK_MS, true)
}

/** Whether a step is the provider step of a sign-in through it (`via`): that sign-in goes on. */
function continues(step: SignInStep, signIn: SignIn): boolean {
  const via = signIn.account.via
  if (!via) return false
  if (step.accountId !== null) return step.accountId === via.id
  return step.site === via.site && step.username !== null && usernameKey(step.username) === usernameKey(via.username)
}

/**
 * A sign-in step is about to go into the agent's browser (values filled, a
 * session restored, a provider named): what any site holds next may be that
 * sign-in's. Every sign-in being watched or remembered in the agent's
 * browser ends, in each of its sessions, but for those this is the provider
 * step of. The step's own account is watched again once it went in
 * (watchSignIn).
 */
export function beginSignInStep(agentSlug: string, step: SignInStep): Promise<void> {
  return endSignIns(agentSlug, (signIn) => !continues(step, signIn))
}

/** The user has the session's browser: a hand-over or a sign-in card waits on them. */
async function userHasBrowser(agentSlug: string, sessionId: string): Promise<boolean> {
  const open = await (await agents.require(agentSlug)).inputs.snapshot(sessionId)
  return open.some((request) => (request.kind === 'browser_input' || request.kind === 'login') && request.scope.sessionId === sessionId)
}

const lookPayloadSchema = z.object({ agentSlug: z.string(), id: z.string() }).strict()
type LookPayload = z.infer<typeof lookPayloadSchema>

/** One look of a watch at its site. It runs again every `POLL_MS` until the watch ends. */
class SessionWatchTask extends Task<LookPayload> {
  readonly type = SESSION_WATCH_TASK
  readonly payloadSchema = lookPayloadSchema

  async execute(payload: LookPayload, ctx: TaskContext): Promise<TaskResult<LookPayload>> {
    const { agentSlug, id } = payload
    const watch = (await appState().get(signIns.key(agentSlug)))?.value.watches.find((other) => other.id === id)
    // A newer step, a restore or a deletion ended the watch.
    if (!watch) return { kind: 'done' }
    let keepWatching = true
    try {
      keepWatching = await captureOnce(agentSlug, watch)
    } catch (error) {
      // The next poll tries again: a container restarting, a page between documents.
      console.error('[browser-vault] Saving a sign-in\'s session failed:', error instanceof Error ? error.message : error)
    }
    if (keepWatching && ctx.now() < watch.until) return { kind: 'next', at: ctx.now() + POLL_MS, payload }
    await changeSignIns(agentSlug, (current) => (current.watches.some((other) => other.id === id) ? {
      watches: current.watches.filter((other) => other.id !== id),
      // The browser it was in is gone: nor does a hand-over finish it.
      last: keepWatching
        ? current.last
        : current.last.filter((signIn) => signIn.sessionId !== watch.sessionId || signIn.account.id !== watch.account.id || signIn.scope.site !== watch.scope.site),
    } : null))
    return { kind: 'done' }
  }
}
export const sessionWatchTask = new SessionWatchTask()

/** Notes what a look saw on its watch (and on the session's last sign-in, a new saved state). False: the watch ended while it looked. */
function noteLook(agentSlug: string, id: string, seen: Pick<Watch, 'lastLook'> & Partial<Pick<Watch, 'hash' | 'savedAt'>>): Promise<boolean> {
  return reduceRecord(signIns.key(agentSlug), (current) => {
    const watch = current?.watches.find((other) => other.id === id)
    if (!current || !watch) return { result: false }
    if (seen.hash === undefined && watch.lastLook.hash === seen.lastLook.hash && watch.lastLook.changed === seen.lastLook.changed) return { result: true }
    return {
      result: true,
      value: {
        watches: current.watches.map((other) => (other === watch ? { ...watch, ...seen } : other)),
        last: seen.hash === undefined
          ? current.last
          : current.last.map((signIn) => (signIn.sessionId === watch.sessionId && signIn.account.id === watch.account.id ? { ...signIn, hash: seen.hash ?? signIn.hash } : signIn)),
      },
    }
  })
}

/**
 * One look at the site's session, saved when it changed. False: stop
 * watching (the browser is gone, someone else's, another kind, or opened
 * again since the step; or the watch ended while it looked).
 */
async function captureOnce(agentSlug: string, watch: Watch): Promise<boolean> {
  const { sessionId } = watch
  // Another kind of browser, or one opened again, is another browser: its state is not this sign-in's.
  const browser = await browserOf(agentSlug, sessionId)
  if (!browser || browser.type !== watch.browserType || browser.generation !== watch.generation) return false
  // What the user does in the browser is theirs to finish (watchAfterHandOver).
  if (await userHasBrowser(agentSlug, sessionId)) return true
  const response = await capture(agentSlug, {
    sessionId,
    site: watch.scope.site,
    origin: watch.scope.origin,
    unlessHash: watch.hash,
  })
  // Closed or held by another session now (409), more than a saved session holds (413), a request the
  // browser refuses (400): none of it changes within the watch.
  if (response.status === 409 || response.status === 413 || response.status === 400) return false
  if (!response.ok) throw new Error(`the browser answered HTTP ${response.status}`)
  const result = captureResponseSchema.parse(await response.json())
  // Changing on look after look, to something new each time: a site that rewrites a cookie on every page.
  const churning = watch.lastLook.changed && result.hash !== watch.lastLook.hash
  const lastLook = { hash: result.hash, changed: result.bundle !== undefined }
  const watching = await noteLook(agentSlug, watch.id, { lastLook })
  // Unchanged; or a newer step, a restore or a deletion ended the watch while it read.
  if (!result.bundle || !watching) return watching
  const now = Date.now()
  // Still changing: a later look saves it (once it holds still, or a minute on), and the last one in any case.
  if (churning && now < watch.until && watch.savedAt !== null && now - watch.savedAt < SAVE_EVERY_MS) return true
  // Revoked, forgotten or deleted while the watch ran, and its stop failed: the account is no longer the agent's to save to.
  if (!await isAccountGranted(agentSlug, watch.account.id)) return false
  await saveAccountSession({ agentSlug, account: watch.account, browserType: watch.browserType, bundle: result.bundle })
  return noteLook(agentSlug, watch.id, { lastLook, hash: result.hash, savedAt: now })
}

/**
 * The user had the browser and is done with it (a hand-over: a passkey, a
 * phone prompt that outlasted the wait; or signed in on the page in place of
 * the card), on the page of `site`; declined, with no site. Done on the site
 * of the session's last sign-in step, that site is looked at again, now, and
 * what changed since is saved. Only for the account's owner: someone else at
 * the browser signs in as themselves, and that is never saved to another
 * person's account, so their being done, or declining, ends the session's
 * sign-ins.
 */
export async function watchAfterHandOver(input: { agentSlug: string; sessionId: string; viewer: string | null; site: string | null }): Promise<void> {
  const { agentSlug, sessionId } = input
  const id = randomUUID()
  // One change of the record: a step or a stop that lands meanwhile makes it decide again from what it left.
  const watched = await reduceRecord(signIns.key(agentSlug), (stored): RecordChange<SignIns, SignIn | null> => {
    const current = stored ?? { watches: [], last: [] }
    const last = current.last.find((signIn) => signIn.sessionId === sessionId)
    const ofSession: SignIn[] = [...current.watches.filter((watch) => watch.sessionId === sessionId), ...(last ? [last] : [])]
    if (ofSession.some((signIn) => (signIn.account.ownerId ?? null) !== (input.viewer ?? null))) {
      const watches = current.watches.filter((watch) => watch.sessionId !== sessionId)
      const lastOfOthers = current.last.filter((signIn) => signIn.sessionId !== sessionId)
      return { result: null, value: watches.length > 0 || lastOfOthers.length > 0 ? { watches, last: lastOfOthers } : null }
    }
    if (!last || Date.now() - last.at > SIGN_IN_MEMORY_MS) return { result: null }
    // Elsewhere (a CAPTCHA on another site), it finished nothing of the sign-in: a watch still running goes on.
    if (!input.site || registrableDomain(input.site) !== registrableDomain(last.scope.site)) return { result: null }
    const { account, browserType, generation, scope, hash } = last
    const signIn: SignIn = { sessionId, account, browserType, generation, scope, hash }
    return { result: signIn, value: withWatch(current, signIn, id, false) }
  })
  if (watched) await scheduleLook(agentSlug, watched, id, 0)
}

/** Stop saving the account's sessions from these agents' browsers: deleted, forgotten, or revoked. */
export async function stopSessionWatches(accountId: string, agentSlugs: string[]): Promise<void> {
  await Promise.all(agentSlugs.map((agentSlug) => endSignIns(agentSlug, (signIn) => signIn.account.id === accountId)))
}
