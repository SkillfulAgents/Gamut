import { useSessionPath } from '@renderer/context/side-chat-scope'
import { useQuery } from '@tanstack/react-query'
import { apiFetch } from '@renderer/lib/api'
import { exitSessionVoiceMode } from '@renderer/lib/voice-mode-handoff'
import {
  loginBrowserClosedSchema,
  loginContextSchema,
  loginFillResultSchema,
  loginFillUnconfirmedSchema,
  loginSessionAnswerSchema,
  loginVaultInfoSchema,
  loginWayResultSchema,
  type LoginContext,
  type LoginVaultInfo,
} from './login-request'
import {
  LoginActionError,
  loginRequestKey,
  rememberLoginValues,
  runLoginAction,
  useLoginRequestState,
  type LoginRecovery,
  type LoginRequestState,
} from './login-request-store'

/**
 * The form cannot be drawn: the browser could not use the fields the agent
 * picked (it says why), or this viewer may not answer the request. Final —
 * anything else (still locating, the browser waking up) is retried.
 */
export class LoginContextUnavailable extends Error {
  constructor(
    message: string,
    readonly problems: string[],
    /** The fields are on this app's own page: nothing may be entered there, by form or by hand. */
    readonly forThisApp = false,
  ) {
    super(message)
  }
}

/** Retry a transient failure while the card is up: fast at first, then every 10 s. */
function retryDelay(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 10_000)
}

/**
 * Where the fields are, as the browser found them: the frame's origin (the
 * site shown, and the only one the values can go to) and how each field
 * takes input. The server waits for the agent's tool to finish locating them.
 */
export function useLoginContext(agentSlug: string, sessionId: string, toolUseId: string, enabled = true) {
  const sessionPath = useSessionPath()
  return useQuery<LoginContext, Error>({
    queryKey: ['login-request-context', agentSlug, sessionId, toolUseId],
    enabled,
    staleTime: Infinity,
    networkMode: 'always',
    retry: (_failureCount, error) => !(error instanceof LoginContextUnavailable),
    retryDelay,
    queryFn: async () => {
      const response = await apiFetch(
        `/api/agents/${agentSlug}/sessions/${sessionPath(sessionId)}/login-request?toolUseId=${encodeURIComponent(toolUseId)}`,
      )
      const data = await response.json().catch(() => null) as { error?: string; problems?: string[]; reason?: string } | null
      if (response.status === 409 || response.status === 403) {
        throw new LoginContextUnavailable(data?.error || 'The sign-in form is not available', data?.problems ?? [], data?.reason === 'this_app')
      }
      if (!response.ok) throw new Error(data?.error || 'The sign-in form is not ready yet')
      return loginContextSchema.parse(data)
    },
  })
}

/** A fill the agent must resume on a fresh page, including what the host saved. */
function interruptedFillState(data: unknown): LoginRequestState | null {
  const closed = loginBrowserClosedSchema.safeParse(data)
  if (closed.success) return { status: 'browser_closed', kept: closed.data.kept ?? null, saveError: closed.data.saveError }
  const unconfirmed = loginFillUnconfirmedSchema.safeParse(data)
  return unconfirmed.success ? { status: 'fill_unconfirmed', username: unconfirmed.data.saved.username } : null
}

/** A picked account that signed in with its saved session instead of its values. Null for any other answer. */
export function sessionState(data: unknown): LoginRequestState | null {
  const answer = loginSessionAnswerSchema.safeParse(data)
  return answer.success ? { status: 'session', ...answer.data.session } : null
}

/** The viewer's own saved accounts and sign-in providers, and whether other members share the agent. */
export function useLoginVaultInfo(agentSlug: string, sessionId: string, toolUseId: string, enabled: boolean) {
  const sessionPath = useSessionPath()
  return useQuery<LoginVaultInfo, Error>({
    queryKey: ['login-request-vault', agentSlug, sessionId, toolUseId],
    enabled,
    // Like the context: this app's own API, reachable with the network down.
    // The card waits for this answer, so a paused query would hold it forever.
    networkMode: 'always',
    staleTime: 30_000,
    retry: 1,
    queryFn: async () => {
      const response = await apiFetch(
        `/api/agents/${agentSlug}/sessions/${sessionPath(sessionId)}/login-request/vault?toolUseId=${encodeURIComponent(toolUseId)}`,
      )
      const data = await response.json().catch(() => null) as { error?: string } | null
      if (!response.ok) throw new Error(data?.error || 'Saved accounts could not be loaded')
      return loginVaultInfoSchema.parse(data)
    },
  })
}

/** What goes with the values: saving, the fields of a later step, a saved account. */
export interface LoginFillOptions {
  heldValues?: string[]
  save?: boolean
  username?: string
  accountId?: string
  sharedAgentAcknowledged?: boolean
}

/** "Or sign in with Google, …": one of the viewer's saved accounts, or one entered by email. */
export type LoginViaProvider = { accountId: string } | { providerId: string; username: string }

interface UseLoginActionsArgs {
  agentSlug: string
  sessionId: string
  toolUseId: string
}

/** What the form can do about a refused fill, from the server's `reason`. */
function recoveryOf(data: Record<string, unknown> | null): LoginRecovery | undefined {
  if (data?.reason === 'account_unavailable') return { reason: 'account_unavailable' }
  if (data?.reason === 'fields_needed' && Array.isArray(data.fields)) {
    return { reason: 'fields_needed', fields: data.fields.filter((index): index is number => Number.isInteger(index)) }
  }
  return undefined
}

async function postJson(url: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await apiFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await response.json().catch(() => null) as Record<string, unknown> | null
  if (!response.ok) throw new LoginActionError(typeof data?.error === 'string' ? data.error : 'Request failed', recoveryOf(data))
  return data ?? {}
}

export function useLoginRequestActions({ agentSlug, sessionId, toolUseId }: UseLoginActionsArgs) {
  const sessionPath = useSessionPath()
  const key = loginRequestKey(agentSlug, sessionId, toolUseId)
  const state = useLoginRequestState(key)
  const base = `/api/agents/${encodeURIComponent(agentSlug)}/sessions/${sessionPath(sessionId)}`

  /**
   * Send the user's values to the page: one per context field, in order
   * (empty for one a saved account fills), plus the fields of a later step.
   */
  const fill = (context: LoginContext, values: string[], options: LoginFillOptions = {}) =>
    runLoginAction<LoginRequestState>(key, 'fill', async () => {
      const data = await postJson(`${base}/fill-login`, { toolUseId, origin: context.origin, values, ...options })
      // Answered elsewhere (another window): nothing was sent.
      if (data.alreadySettled) return { status: 'settled' }
      const interrupted = interruptedFillState(data)
      if (interrupted) return interrupted
      const session = sessionState(data)
      if (session) return session
      const result = loginFillResultSchema.parse(data)
      rememberLoginValues(agentSlug, sessionId, context.origin, context.fields, values)
      return { status: 'filled', result }
    })

  /** The password manager supplies the whole login, including on an identifier-only step. */
  const fillCredential = (credentialId: string, options: Pick<LoginFillOptions, 'save' | 'sharedAgentAcknowledged'>) =>
    runLoginAction<LoginRequestState>(key, 'credential', async () => {
      const data = await postJson(`${base}/fill-login-credential`, { toolUseId, credentialId, ...options })
      if (data.alreadySettled === true) return { status: 'settled' }
      const interrupted = interruptedFillState(data)
      if (interrupted) return interrupted
      const result = loginFillResultSchema.safeParse(data)
      if (!result.success) throw new Error('The saved login was sent, but the answer could not be read. Check the browser view.')
      return { status: 'filled', result: result.data }
    })

  /** The user signs in to the site through an account on another site: the agent is told which. */
  const signInVia = (context: LoginContext, provider: LoginViaProvider, sharedAgentAcknowledged: boolean) =>
    runLoginAction<LoginRequestState>(key, 'via', async () => {
      const data = await postJson(`${base}/login-via`, { toolUseId, origin: context.origin, provider, sharedAgentAcknowledged })
      if (data.alreadySettled) return { status: 'settled' }
      const session = sessionState(data)
      if (session) return session
      const answer = data as { provider?: { site?: unknown; username?: unknown } }
      return {
        status: 'via',
        provider: typeof answer.provider?.username === 'string' ? answer.provider.username : '',
      }
    })

  /**
   * The way the user picked on a page that asks how to verify it's you: the
   * host clicks it. For the page's only way with nothing to click, they say
   * they answered it on their device.
   */
  const chooseWay = (context: LoginContext, index: number) =>
    runLoginAction<LoginRequestState>(key, 'way', async () => {
      const data = await postJson(`${base}/login-way`, { toolUseId, origin: context.origin, index })
      if (data.alreadySettled) return { status: 'settled' }
      if (data.browserClosed === true) return { status: 'browser_closed', kept: null }
      const result = loginWayResultSchema.parse(data)
      return { status: 'way', label: context.ways[index]?.label ?? '', clicked: result.clicked, problems: result.problems }
    })

  /**
   * "Also add an authenticator app" on a step of two-step verification: the
   * agent is asked now, apart from how the request is answered.
   */
  const requestMethod = async () => {
    await postJson(`${base}/login-request/method`, { toolUseId })
  }

  /** The user signed in on the page themselves. */
  const completeManually = () =>
    runLoginAction<LoginRequestState>(key, 'manual', async () => {
      const data = await postJson(`${base}/complete-login`, { toolUseId, action: 'manual' })
      return data.alreadySettled ? { status: 'settled' } : { status: 'manual' }
    })

  /** The header X closes voice mode before the server ends the turn and the composer returns. */
  const decline = () =>
    runLoginAction<LoginRequestState>(key, 'decline', async () => {
      exitSessionVoiceMode(sessionId)
      const data = await postJson(`${base}/complete-login`, { toolUseId, action: 'decline' })
      return data.alreadySettled ? { status: 'settled' } : { status: 'declined' }
    })

  return { state, fill, fillCredential, signInVia, chooseWay, requestMethod, completeManually, decline }
}
