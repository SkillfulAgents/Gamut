/**
 * `/api/d/<pass>/...`: a dashboard served under its pass (shared/lib/dashboard-pass).
 * There is no sign-in here: the pass is the credential, so this router has no
 * Authenticated(), and the viewer's cookies and Authorization are ignored.
 * It answers the dashboard's own paths and AI, billed to the viewer,
 * and nothing else. Every response carries a `sandbox` CSP, so a dashboard
 * document has no origin and holds no sign-in of its own.
 */
import { Hono, type Context, type Next } from 'hono'
import { cors } from 'hono/cors'
import { tryDecodeURI } from 'hono/utils/url'
import { runWithRequestUser } from '@shared/lib/platform-attribution'
import { authorizeDashboardPass, dashboardPassExpiresAt, type DashboardPass } from '@shared/lib/dashboard-pass/dashboard-pass'
import { SignedFileUrlError } from '@shared/lib/signed-file-urls/signed-file-urls'
import { buildDashboardViewPath } from '@shared/lib/dashboard-url'
import { getAgentId, ResolveAgent } from '../middleware/auth'
import { proxyArtifactRequest } from './agents'
import { llmHandlers } from './llm'

const PASS_CONTEXT_KEY = 'dashboardPass'

// The container's own routes under /artifacts/:slug (agent-container/src/server.ts). A pass reaches only the dashboard.
const CONTAINER_ROUTES = new Set(['POST /create', 'POST /start', 'POST /widget/refresh', 'GET /logs', 'GET /widget/logs', 'DELETE '])

function isContainerRoute(c: Context): boolean {
  // The sub-path proxyArtifactRequest forwards, decoded as the container's router decodes it.
  // eslint-disable-next-line local-rules/no-unhandled-throwing-builtins -- c.req.url is always a valid URL
  const forwarded = new URL(c.req.url).pathname.match(/\/artifacts\/[^/]+(.*)$/)?.[1] ?? ''
  const method = c.req.method === 'HEAD' ? 'GET' : c.req.method
  return CONTAINER_ROUTES.has(`${method} ${tryDecodeURI(forwarded)}`)
}

const dashboardPass = new Hono()

// The document has no origin, so every request it makes is cross-origin, with Origin: null.
dashboardPass.use('*', cors({ maxAge: 600 }))

dashboardPass.use('*', async (c, next) => {
  await next()
  // Beside the dashboard's own policy, if any: the browser enforces both.
  c.res.headers.append('Content-Security-Policy', 'sandbox allow-scripts allow-forms allow-popups allow-downloads')
  // The pass is in the URL: a page or request must not hand it on.
  c.res.headers.set('Referrer-Policy', 'no-referrer')
})

dashboardPass.use('*', async (c: Context, next: Next) => {
  let grant
  try {
    grant = await authorizeDashboardPass(c.req.param('token') ?? '')
  } catch (error) {
    if (error instanceof SignedFileUrlError) return c.json({ error: error.message }, error.status)
    throw error
  }
  const { pass, principal } = grant
  // A pass opened as a page of its own: the wrapper frames it, so it never runs as the top-level document.
  if (c.req.method === 'GET' && c.req.header('sec-fetch-dest') === 'document') {
    return c.redirect(buildDashboardViewPath(pass.a, pass.d), 302)
  }
  c.set(PASS_CONTEXT_KEY as never, pass as never)
  c.set('user' as never, principal.account as never)
  return runWithRequestUser(principal.userId, () => next())
})

async function proxyPassDashboard(c: Context) {
  const pass = c.get(PASS_CONTEXT_KEY as never) as DashboardPass
  if (getAgentId(c) !== pass.a || c.req.param('artifactSlug') !== pass.d || isContainerRoute(c)) {
    return c.json({ error: 'Not found' }, 404)
  }
  try {
    return await proxyArtifactRequest(c, {
      prefix: `/api/d/${c.req.param('token')}`,
      expiresAt: dashboardPassExpiresAt(pass),
    })
  } catch (error: any) {
    console.error('Failed to proxy artifact:', error)
    return c.json({ error: error.message || 'Failed to proxy artifact' }, 502)
  }
}

dashboardPass.all('/api/agents/:id/artifacts/:artifactSlug/*', ResolveAgent(), proxyPassDashboard)
dashboardPass.all('/api/agents/:id/artifacts/:artifactSlug', ResolveAgent(), proxyPassDashboard)
// The AI helper's SDK is public and served at the app root (api/index.ts, cf/index.ts).
dashboardPass.get('/api/llm/anthropic-sdk.js', (c) => c.redirect('/api/llm/anthropic-sdk.js'))
dashboardPass.route('/api/llm', llmHandlers)
dashboardPass.all('*', (c) => c.json({ error: 'Not found' }, 404))

export default dashboardPass
