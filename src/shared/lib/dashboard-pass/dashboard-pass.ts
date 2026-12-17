/**
 * A dashboard pass: the credential an agent-written dashboard holds instead of
 * the viewer's sign-in. The dashboard is served at `/api/d/<pass>/...` with a
 * `sandbox` CSP, so the browser gives its document no origin and sends it none
 * of the viewer's cookies; the pass in the path is all it can present.
 *
 * The pass names the viewer, their session, the agent and the dashboard. It
 * opens that dashboard and AI, billed to the viewer, and nothing else
 * (src/api/routes/dashboard-pass.ts). It is stable within a time window, so
 * reopening a dashboard reuses its URL and the browser cache, and it is valid
 * through the next window. Every request checks again that the session is
 * alive and the viewer can still read the agent.
 *
 * `<payload>.<signature>`, both base64url, signed with the signed-file key
 * under its own label (signed-file-token.ts).
 */
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@shared/lib/db'
import { authSession } from '@shared/lib/db/schema'
import { signPayload, verifyPayload } from '@shared/lib/signed-file-urls/signed-file-token'
import { principalFor, requireAgentRole, SignedFileUrlError, type Principal } from '@shared/lib/signed-file-urls/signed-file-urls'

export const DASHBOARD_PASS_PREFIX = '/api/d/'
export const DASHBOARD_PASS_WINDOW_MS = 2 * 60 * 60_000

const SIGNATURE_LABEL = 'gamut:dashboard-pass:'

const payloadSchema = z.object({
  /** The viewer the dashboard's calls are billed to. */
  u: z.string().min(1).max(256),
  /** Their sign-in session: the pass ends with it. */
  s: z.string().min(1).max(256),
  a: z.string().min(1).max(256),
  d: z.string().min(1).max(256),
  /** The time window it was minted in. */
  w: z.number().int().nonnegative(),
}).strict()

export type DashboardPass = z.infer<typeof payloadSchema>

export function dashboardPassExpiresAt(pass: DashboardPass): number {
  return (pass.w + 2) * DASHBOARD_PASS_WINDOW_MS
}

export async function mintDashboardPass(
  viewer: { userId: string; sessionId: string },
  agentSlug: string,
  dashboardSlug: string,
  now: number = Date.now(),
): Promise<string> {
  const payload: DashboardPass = { u: viewer.userId, s: viewer.sessionId, a: agentSlug, d: dashboardSlug, w: Math.floor(now / DASHBOARD_PASS_WINDOW_MS) }
  return signPayload(SIGNATURE_LABEL, payload)
}

export interface DashboardPassGrant {
  pass: DashboardPass
  principal: Principal
}

/**
 * The pass and its viewer, when the pass is ours, unexpired, its session is
 * still signed in and its viewer can still read the agent. Throws
 * `SignedFileUrlError` (401 invalid or expired, 403 access lost, 404 agent gone).
 */
export async function authorizeDashboardPass(token: string, now: number = Date.now()): Promise<DashboardPassGrant> {
  const parsed = payloadSchema.safeParse(await verifyPayload(SIGNATURE_LABEL, token))
  const pass = parsed.success ? parsed.data : null
  if (!pass || dashboardPassExpiresAt(pass) <= now) throw new SignedFileUrlError(401, 'Invalid or expired dashboard pass')
  const session = await db.select({ userId: authSession.userId, expiresAt: authSession.expiresAt }).from(authSession).where(eq(authSession.id, pass.s)).get()
  if (!session || session.userId !== pass.u || session.expiresAt.getTime() <= now) {
    throw new SignedFileUrlError(401, 'Invalid or expired dashboard pass')
  }
  const principal = await principalFor(pass.u, now)
  await requireAgentRole(principal, pass.a, 'viewer')
  return { pass, principal }
}
