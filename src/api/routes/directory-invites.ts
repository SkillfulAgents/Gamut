import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { resolvePublicAppBaseUrl } from '@shared/lib/agent-integrations/app-link'
import { isAuthMode } from '@shared/lib/auth/mode'
import { finishInviteVerification, INVITE_CHALLENGE_COOKIE, INVITE_COOKIE_SECONDS, INVITE_PROOF_COOKIE,
  startInviteVerification } from '@shared/lib/team-directory/invite-identity'
import { DIRECTORY_INVITES_PATH, JOIN_LINK_PARAM } from '@shared/lib/team-directory/invite-schema'

const router = new Hono()
const join = (email: string) => `/?${JOIN_LINK_PARAM}=${encodeURIComponent(email)}`
const cookieOptions = (secure: boolean) => ({ path: '/api', secure, sameSite: 'Lax', httpOnly: true, maxAge: INVITE_COOKIE_SECONDS }) as const

router.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  if (!isAuthMode()) return c.notFound()
  await next()
})
router.onError((_error, c) => c.text('Could not verify the invitation. Reopen your invitation link and sign in with the invited work account. Contact your workspace admin if the problem continues.', 400))

router.get('/callback', async (c) => {
  const { state, code } = c.req.query()
  const verifier = getCookie(c, INVITE_CHALLENGE_COOKIE)
  const result = state && code && verifier ? await finishInviteVerification(state, code, verifier) : null
  if (!result) return c.text('This invitation could not be verified. Reopen your invitation link and use the work account that was invited.', 400)
  const secure = (await resolvePublicAppBaseUrl(c.req.raw))?.startsWith('https://') ?? false
  setCookie(c, INVITE_CHALLENGE_COOKIE, '', { ...cookieOptions(secure), maxAge: 0 })
  setCookie(c, INVITE_PROOF_COOKIE, result.proof, cookieOptions(secure))
  return c.redirect(join(result.email))
})

router.get('/:userId', async (c) => {
  const base = await resolvePublicAppBaseUrl()
  if (!base) return c.text('Ask your workspace admin to configure the public Gamut URL for invitations.', 503)
  const result = await startInviteVerification(c.req.param('userId'), `${base}${DIRECTORY_INVITES_PATH}/callback`)
  if (!result) return c.text('This invitation is unavailable or has already been claimed. Sign in to Gamut or ask the person who invited you.', 404)
  if (result.email) return c.redirect(join(result.email))
  if (!result.url || !result.cookie) return c.notFound()
  setCookie(c, INVITE_CHALLENGE_COOKIE, result.cookie, cookieOptions(base.startsWith('https://')))
  return c.redirect(result.url)
})
export default router
