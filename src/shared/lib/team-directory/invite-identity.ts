import { randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { parse as parseCookies } from 'hono/utils/cookie'
import { z } from 'zod'
import { appState, defineNamespace, digestKeyPart } from '@shared/lib/app-state'
import { db } from '@shared/lib/db'
import { user } from '@shared/lib/db/schema'
import { getDirectoryProvider } from './registry'
import { listDirectoryConnections, openDirectory } from './store'

export const INVITE_CHALLENGE_COOKIE = 'gamut_directory_challenge'
export const INVITE_PROOF_COOKIE = 'gamut_directory_proof'
export const INVITE_COOKIE_SECONDS = 15 * 60
const expiry = { ttlMs: INVITE_COOKIE_SECONDS * 1000, onUpdate: 'keep' } as const
const identity = z.object({ userId: z.string(), provider: z.string(), tenantId: z.string(), remoteId: z.string() })
const challenges = defineNamespace({ name: 'oauth:directory-invite', consistency: 'strong', expiry,
  schema: identity.extend({ challenge: z.string(), redirectUrl: z.string() }) })
const proofs = defineNamespace({ name: 'auth:directory-invite', consistency: 'strong', expiry, schema: identity })
const randomToken = () => randomBytes(32).toString('base64url')

async function invitation(userId: string) {
  const row = await db.select({ provider: user.directoryProvider, tenantId: user.directoryTenantId, remoteId: user.directoryRemoteId,
    status: user.status, email: user.email }).from(user).where(eq(user.id, userId)).get()
  return row?.status === 'invited' ? row : null
}

async function connected(provider: string, tenantId: string) {
  const connection = (await listDirectoryConnections()).find(row => row.provider === provider && row.tenantId === tenantId)
  if (!connection) throw new Error('The workspace must reconnect this directory before the invitation can be verified.')
  const directory = await openDirectory(connection)
  if (!directory.inviteIdentity) throw new Error('The directory cannot verify this invitation.')
  return directory.inviteIdentity
}

/** Keep Gamut sign-in independent: a directory proves the recipient of a share, and Gamut applies its usual signup/SSO policy. */
export async function startInviteVerification(userId: string, redirectUrl: string) {
  const row = await invitation(userId)
  if (!row) return null
  const { provider, tenantId, remoteId, email } = row
  if (!provider) return { email }
  const definition = getDirectoryProvider(provider)
  if (!definition) return null
  if (!definition.requiresInviteIdentity) return { email }
  if (!tenantId || !remoteId) return null
  const verifier = await connected(provider, tenantId)
  const state = randomToken()
  // PKCE also binds the auth code to the browser that started this exact request.
  const cookie = randomToken()
  const challenge = digestKeyPart(cookie)
  const url = verifier.authorizationUrl({ redirectUrl, state, challenge, email })
  await appState().insertIfAbsent(challenges.key(digestKeyPart(state)), { userId, provider, tenantId, remoteId, challenge, redirectUrl })
  return { url, cookie }
}

export async function finishInviteVerification(state: string, code: string, verifier: string) {
  const key = challenges.key(digestKeyPart(state))
  const pending = await appState().get(key)
  if (!pending || pending.value.challenge !== digestKeyPart(verifier)) return null
  if (!(await appState().consume(key, { revision: pending.revision })).consumed) return null
  const expected = pending.value
  const row = await invitation(expected.userId)
  if (!row || row.provider !== expected.provider || row.tenantId !== expected.tenantId || row.remoteId !== expected.remoteId) return null
  const issuer = await connected(expected.provider, expected.tenantId)
  const found = await issuer.verify({ state, code, verifier, redirectUrl: expected.redirectUrl })
  if (found.tenantId !== expected.tenantId || found.remoteId !== expected.remoteId) return null
  const proof = randomToken()
  await appState().insertIfAbsent(proofs.key(digestKeyPart(proof)), identity.parse(expected))
  return { proof, email: row.email }
}

/** Called before inserting either a Better Auth SSO account or an invited password account. */
export async function canLinkInvitedIdentity(userId: string, headers?: Headers | null): Promise<boolean> {
  const row = await invitation(userId)
  if (!row?.provider) return true
  const provider = getDirectoryProvider(row.provider)
  if (!provider) return false
  if (!provider.requiresInviteIdentity) return true
  const token = parseCookies(headers?.get('cookie') ?? '', INVITE_PROOF_COOKIE)[INVITE_PROOF_COOKIE]
  if (!token) return false
  const proof = (await appState().get(proofs.key(digestKeyPart(token))))?.value
  return !!proof && proof.userId === userId && proof.provider === row.provider &&
    proof.tenantId === row.tenantId && proof.remoteId === row.remoteId
}
