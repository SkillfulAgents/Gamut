import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'

const account = vi.hoisted(() => ({ id: 'a1', providerName: 'composio', providerConnectionId: 'conn_1' }))
vi.mock('./remote-account', () => ({ withRemoteAttribution: vi.fn(async (_id: string, _toolkit: string, run: (a: typeof account) => unknown) => run(account)) }))
vi.mock('@shared/lib/composio/client', () => ({ resolveComposioAuth: vi.fn(async () => ({ localApiKey: null, platformToken: 'plat', userId: null })) }))
vi.mock('@shared/lib/platform-auth/config', () => ({ getPlatformProxyBaseUrl: () => 'https://proxy.test' }))
const member = vi.hoisted(() => ({ bearer: null as string | null }))
vi.mock('@shared/lib/platform-attribution', () => ({ attribution: { current: async () => member.bearer ? { bearerToken: () => member.bearer } : null } }))

const { forgetGithubDriveToken, GithubAppNotInstalledError, githubDriveToken } = await import('./github-drive-token')
const { resolveComposioAuth } = await import('@shared/lib/composio/client')

const drive = { accountId: 'a1', repoId: 7, owner: 'acme', repo: 'notes', branch: 'main', path: '' }
const minted = (token: string) => Response.json({ token, expires_at: new Date(Date.now() + 60 * 60_000).toISOString(), access: 'write' })
const refused = (status: number, extra: Record<string, unknown> = {}) => Response.json({ message: 'The Gamut GitHub App is not installed on acme/notes', ...extra }, { status })
const platform = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()

beforeEach(() => {
  vi.stubGlobal('fetch', platform)
  vi.stubEnv('SUPERAGENT_IS_PACKAGED', '1')
  account.providerName = 'composio'
  account.providerConnectionId = 'conn_1'
  member.bearer = null
  forgetGithubDriveToken(drive)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  platform.mockReset()
})

describe('githubDriveToken', () => {
  it("asks the platform for the drive's repository on the connection, then reuses the token until its last 5 minutes", async () => {
    vi.useFakeTimers()
    platform.mockResolvedValueOnce(minted('ghs_1')).mockResolvedValueOnce(minted('ghs_2'))
    expect(await githubDriveToken(drive)).toBe('ghs_1')
    expect(platform.mock.calls[0]?.[0]).toBe('https://proxy.test/v1/composio/github/drive_token')
    expect(JSON.parse(String(platform.mock.calls[0]?.[1].body))).toEqual({ connected_account_id: 'conn_1', repo_id: 7 })
    expect(new Headers(platform.mock.calls[0]?.[1].headers).get('Authorization')).toBe('Bearer plat')

    vi.advanceTimersByTime(54 * 60_000)
    expect(await githubDriveToken(drive)).toBe('ghs_1')
    vi.advanceTimersByTime(2 * 60_000)
    expect(await githubDriveToken(drive)).toBe('ghs_2')
  })

  it('asks again after a reconnect, after GitHub refused the token, and after a sign-in as someone else', async () => {
    platform.mockImplementation(async () => minted('ghs_x'))
    await githubDriveToken(drive)
    account.providerConnectionId = 'conn_2'
    await githubDriveToken(drive)
    forgetGithubDriveToken(drive)
    await githubDriveToken(drive)
    vi.mocked(resolveComposioAuth).mockResolvedValueOnce({ localApiKey: null, platformToken: 'plat_other', userId: null })
    await githubDriveToken(drive)
    expect(platform).toHaveBeenCalledTimes(4)
    // The request's member is the bearer sent, so a token minted as one member is never reused for another.
    member.bearer = 'member_a'
    await githubDriveToken(drive)
    expect(new Headers(platform.mock.calls[4]?.[1].headers).get('Authorization')).toBe('Bearer member_a')
    member.bearer = 'member_b'
    await githubDriveToken(drive)
    expect(platform).toHaveBeenCalledTimes(6)
  })

  it('names each refusal by its cause', async () => {
    platform.mockResolvedValueOnce(refused(409, { code: 'github_app_not_installed' }))
    const error = await githubDriveToken(drive).catch(e => e)
    expect(error).toBeInstanceOf(GithubAppNotInstalledError)
    expect(error).toMatchObject({ message: 'The Gamut GitHub App is not installed on acme/notes' })

    platform.mockResolvedValueOnce(refused(404))
    await expect(githubDriveToken(drive)).rejects.toMatchObject({ code: 'not-accessible' })
    platform.mockResolvedValueOnce(new Response(null, { status: 401 }))
    await expect(githubDriveToken(drive)).rejects.toBeInstanceOf(WorkspaceFileError)
    platform.mockResolvedValueOnce(refused(503))
    await expect(githubDriveToken(drive)).rejects.toMatchObject({ status: 503 })
  })

  it('refuses a connection the platform cannot vouch for without asking it, even with a token cached', async () => {
    platform.mockResolvedValueOnce(minted('ghs_1'))
    await githubDriveToken(drive)
    vi.mocked(resolveComposioAuth).mockResolvedValueOnce({ localApiKey: 'own', platformToken: null, userId: null })
    await expect(githubDriveToken(drive)).rejects.toMatchObject({ code: 'not-accessible', message: 'Connect GitHub through Gamut to use it for drives.' })
    account.providerName = 'nango'
    await expect(githubDriveToken(drive)).rejects.toMatchObject({ code: 'not-accessible', message: 'Connect GitHub through Gamut to use it for drives.' })
    expect(platform).toHaveBeenCalledTimes(1)
    account.providerName = 'composio'
    vi.mocked(resolveComposioAuth).mockResolvedValueOnce({ localApiKey: null, platformToken: null, userId: null })
    await expect(githubDriveToken(drive)).rejects.toMatchObject({ code: 'not-accessible', message: 'Sign in to Gamut to use GitHub drives' })
    expect(platform).toHaveBeenCalledTimes(1)
  })
})
