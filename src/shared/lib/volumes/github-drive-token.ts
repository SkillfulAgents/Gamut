import { z } from 'zod'
import { resolveComposioAuth } from '@shared/lib/composio/client'
import { getPlatformProxyBaseUrl } from '@shared/lib/platform-auth/config'
import { attribution } from '@shared/lib/platform-attribution'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import type { GithubVolumeConfig } from './github-schema'
import { withRemoteAttribution } from './remote-account'
import { renewalTimes } from './platform-mountable-volume'
import { VolumeError } from './volume-error'

/** The repository's owner must install Gamut's GitHub app before its drive mounts. */
export class GithubAppNotInstalledError extends VolumeError {
  constructor(message: string) {
    super(message, 403)
    this.name = 'GithubAppNotInstalledError'
  }
}

// Unset counts as packaged, so a shipped build never reads the dev token.
function devToken(): string | undefined {
  return process.env.SUPERAGENT_IS_PACKAGED === '0' ? process.env.SUPERAGENT_DEV_GITHUB_DRIVE_TOKEN || undefined : undefined
}

const mintedSchema = z.object({ token: z.string(), expires_at: z.coerce.date() })
const refusalSchema = z.object({ message: z.string(), code: z.string().optional() })

const OUTSIDE = 'Connect GitHub through Gamut to use it for drives.'
const SIGN_IN = 'Sign in to Gamut to use GitHub drives'
const unavailable = () => new VolumeError('GitHub drives are unavailable. Please try again.', 503)

// A reconnect gives the account a new connection, and a sign-in as someone else a new bearer, so an entry counts
// only for the connection and bearer it was minted with (as Gamut drive grants, platform-mountable-volume.ts slotOf).
const tokens = new Map<string, { connectionId: string; bearer: string; token: string; renewAt: number }>()
const keyOf = (drive: GithubVolumeConfig) => `${drive.accountId}:${drive.repoId}`

/** The token container git uses for a GitHub drive's repository, minted by the platform as the connection's owner and reused until near its end. */
export async function githubDriveToken(drive: GithubVolumeConfig): Promise<string> {
  const dev = devToken()
  if (dev) return dev
  return withRemoteAttribution(drive.accountId, 'github', async account => {
    const base = getPlatformProxyBaseUrl()
    const composio = await resolveComposioAuth()
    if (account.providerName !== 'composio' || composio.localApiKey) throw new WorkspaceFileError('not-accessible', OUTSIDE)
    if (!base || !composio.platformToken) throw new WorkspaceFileError('not-accessible', SIGN_IN)
    // The bearer the fetch interceptor sends: the request's member when it has one, else the stored token.
    const bearer = (await attribution.current())?.bearerToken() ?? composio.platformToken
    const key = keyOf(drive)
    const cached = tokens.get(key)
    if (cached?.connectionId === account.providerConnectionId && cached.bearer === bearer && cached.renewAt > Date.now()) return cached.token
    const headers = new Headers({ 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` })
    let response: Response
    try {
      response = await fetch(`${base}/v1/composio/github/drive_token`, {
        method: 'POST', headers, signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ connected_account_id: account.providerConnectionId, repo_id: drive.repoId }),
      })
    } catch {
      throw unavailable()
    }
    const body: unknown = await response.json().catch(() => null)
    if (response.ok) {
      const minted = mintedSchema.safeParse(body)
      if (!minted.success) throw unavailable()
      const sentAt = Date.parse(response.headers.get('date') ?? '')
      const { renewAt } = renewalTimes(minted.data.expires_at, Number.isNaN(sentAt) ? undefined : sentAt)
      tokens.set(key, { connectionId: account.providerConnectionId, bearer, token: minted.data.token, renewAt })
      return minted.data.token
    }
    tokens.delete(key)
    const refusal = refusalSchema.safeParse(body)
    if (refusal.success && refusal.data.code === 'github_app_not_installed') throw new GithubAppNotInstalledError(refusal.data.message)
    if (response.status === 403 || response.status === 404) throw new WorkspaceFileError('not-accessible', 'GitHub refused access. Check the account connection.')
    if (response.status === 401) throw new WorkspaceFileError('not-accessible', SIGN_IN)
    throw unavailable()
  })
}


/** GitHub refused the cached token (an uninstall revokes it), so the next request asks the platform. */
export function forgetGithubDriveToken(drive: GithubVolumeConfig): void {
  tokens.delete(keyOf(drive))
}
