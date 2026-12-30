import { randomUUID } from 'crypto'
import { z } from 'zod'
import { agents } from '@shared/lib/agent-actor'
import { isAuthMode } from '@shared/lib/auth/mode'
import { background } from '@shared/lib/background'
import { Task, taskManager, type TaskContext, type TaskResult } from '@shared/lib/background-work'
import { db } from '@shared/lib/db'
import { messageAuthor } from '@shared/lib/db/schema'
import { getRequestUserId, runWithOptionalUser } from '@shared/lib/platform-attribution/request-context'
import { buildSignInMethodRequestMessage } from '@shared/lib/utils/sign-in-method-request'
import { recordPasskeyFor } from './passkey-capture'
import { getAccount, markSignInMethodAsked, type VaultAccount } from './vault-service'

/**
 * The owner's request for a sign-in method, put to the agent as the owner's
 * own message in the session the moment it is made: they ticked "Also add a
 * passkey or authenticator app" in the sign-in card, or turned it on in
 * Settings → Logins (asked when an agent next signs in with the account).
 * Queued like a message they send mid-turn, it reaches the agent with the
 * next tool result as "the user sent a new message", while the browser is
 * still signed in and the user still there: a site often asks for its
 * password again before it adds a passkey. Its note draws it in the
 * transcript as the form's (sign-in-method-request). The agent's tab is
 * armed then to record the passkey a page creates (passkey-capture): the
 * agent adds one as a person would, with nothing to call. Once per session
 * and account.
 *
 * Beside a tool result, agents sometimes take it for the page's words ("a
 * message inside a tool result, written as if it were from you"): live, 7 of
 * 7 acted on it at a code step, 1 of 4 at a page that asks how to verify it's
 * you, and a repeat at the next step did not help. As a turn of its own it
 * was acted on 8 of 9. So when the turn it joined ends with nothing added, it
 * goes again, as a turn of its own.
 *
 * What waits for the turn to end is a task (`AFTER_TURN_TASK`), so the wait
 * does not end with the request that started it.
 */

/** How long the request waits for the turn it joined to end; past that, the next sign-in with the account asks again. */
const TURN_WAIT_MS = 30 * 60 * 1000
const AFTER_TURN_TASK = 'browser-vault.ask-after-turn'

type Asking = {
  agentSlug: string
  sessionId: string
  account: Pick<VaultAccount, 'id' | 'site' | 'origin' | 'username' | 'ownerId'>
  from: 'card' | 'logins'
}

export async function askForSignInMethod(input: Asking): Promise<boolean> {
  const { agentSlug, sessionId, account } = input
  if (!(await markSignInMethodAsked(account.id, sessionId))) return false
  await recordPasskeyFor({ agentSlug, sessionId, account, asked: { request: true } })
  const delivery = await deliverRequest({ ...input, again: false })
  if (delivery.status === 'sent' && delivery.queued) await askAfterTurn({ agentSlug, sessionId, accountId: account.id, askedFrom: input.from })
  return true
}

const afterTurnSchema = z.object({
  agentSlug: z.string(),
  sessionId: z.string(),
  accountId: z.string(),
  /** Where the request came from, when it already went to the agent in the turn waited for: it goes again. Null: it has not gone yet. */
  askedFrom: z.enum(['card', 'logins']).nullable(),
  /** When the wait gives up. */
  until: z.number(),
  /** The user whose request started the wait: the turn the ask starts is theirs. */
  userId: z.string().nullable(),
}).strict()
type AfterTurn = z.infer<typeof afterTurnSchema>

function askAfterTurn(wait: Pick<AfterTurn, 'agentSlug' | 'sessionId' | 'accountId' | 'askedFrom'>): Promise<void> {
  const { agentSlug, sessionId, accountId, askedFrom } = wait
  return taskManager().at(Date.now(), `${AFTER_TURN_TASK}:${agentSlug}:${sessionId}:${accountId}:${askedFrom ? 'again' : 'first'}`, {
    taskType: AFTER_TURN_TASK,
    payload: { ...wait, until: Date.now() + TURN_WAIT_MS, userId: getRequestUserId() ?? null },
  })
}

/** The turn ended with the account's request still open: the agent is asked, as a turn of its own. */
class AskAfterTurnTask extends Task<AfterTurn> {
  readonly type = AFTER_TURN_TASK
  readonly payloadSchema = afterTurnSchema

  async execute(wait: AfterTurn, ctx: TaskContext): Promise<TaskResult<AfterTurn>> {
    await runWithOptionalUser(wait.userId, async () => {
      const { agentSlug, sessionId, askedFrom } = wait
      if ((await (await agents.require(agentSlug)).sessions.waitForIdle(sessionId, { timeoutMs: wait.until - ctx.now() })) === 'timeout') return
      // Answered meanwhile (a method added, none to add) or taken back: nothing to ask.
      const account = await getAccount(wait.accountId)
      const requested = account?.signInMethods.requested
      if (!account || !requested) return
      if (askedFrom) {
        await recordPasskeyFor({ agentSlug, sessionId, account, asked: { request: true } })
        await deliverRequest({ agentSlug, sessionId, account, from: askedFrom, again: true })
      } else if (requested.askedIn !== sessionId) {
        await askForSignInMethod({ agentSlug, sessionId, account, from: requested.from })
      }
    })
    return { kind: 'done' }
  }
}
export const askAfterTurnTask = new AskAfterTurnTask()

async function deliverRequest(input: Asking & { again: boolean }) {
  const { agentSlug, sessionId, account } = input
  const uuid = randomUUID()
  // The owner's message: attributed to them where messages are.
  if (isAuthMode() && account.ownerId) await db.insert(messageAuthor).values({ id: uuid, sessionId, agentSlug, userId: account.ownerId })
  const content = buildSignInMethodRequestMessage({ username: account.username, site: account.site, from: input.from, again: input.again })
  return (await agents.require(agentSlug)).messages.deliver({
    sessionId,
    content,
    uuid,
    options: { shouldQuery: true },
    // The user asked in this session, and the card stays open: never cancel
    // the sign-in it waits on, as a typed message would.
    promote: true,
    coalesce: true,
    // Every window draws it at once, the owner's too: no window sent it.
    echo: { content },
    context: { sender: { type: 'human', ...(account.ownerId ? { id: account.ownerId } : {}) } },
  })
}

/**
 * The user ticked the box on a sign-in card: the request stays on the account,
 * and the agent's tab records a passkey from now. The agent is asked when that
 * card is answered, with the sign-in step that answers it (askForRequestedMethod):
 * a message sent while the card is open would supersede it, as a typed one
 * does, and the code the user is typing would go nowhere. A card answered
 * with no step (declined, the page taking a phone prompt by itself) leaves
 * the ask to the end of the turn.
 */
export async function requestedOnCard(input: { agentSlug: string; sessionId: string; account: Asking['account'] }): Promise<void> {
  const { agentSlug, sessionId, account } = input
  await recordPasskeyFor({ agentSlug, sessionId, account, asked: { request: true } })
  await askAfterTurn({ agentSlug, sessionId, accountId: account.id, askedFrom: null })
}

/**
 * A sign-in step for the account went in (the user's or the vault's fill, a
 * way picked, a saved session): the agent is asked for the method its owner
 * requested (the card's box, Settings → Logins), once per session.
 */
export function askForRequestedMethod(agentSlug: string, sessionId: string, account: VaultAccount): void {
  const requested = account.signInMethods.requested
  if (!requested || requested.askedIn === sessionId) return
  background(askForSignInMethod({ agentSlug, sessionId, account, from: requested.from }), { name: 'browser-vault.ask-for-sign-in-method' })
}
