import { afterEach, expect, it, vi } from 'vitest'
import { TeamsApi } from './teams-api'
import { teamsActivitySchema, teamsIncomingMessage } from './teams-activity'
import { TeamsFactorySender } from './teams-factory-blueprint'
import { TeamsFactoryInstance } from './teams-factory-lifecycle'

const identity = {
  tenantId: '36bf1c7a-5b06-4b91-b17c-379d2ec732f7', blueprintId: '43ef89ec-db95-437e-aea4-1456edc93e02',
  agentUserId: '6350450b-04e4-4eca-93a7-daf5a08b5fdf', agentClientId: '0f28fd19-cbbc-4b0d-91a8-00b74e13daab',
  agentPrincipalId: '664bdf5a-34f5-40c8-a9b0-b9b1aaa70b0c',
}
const url = 'https://tenant-my.sharepoint.com/personal/user/Documents/example.csv'
const instance = new TeamsFactoryInstance('installation', identity)
const api = new TeamsApi({ tenantId: identity.tenantId, appId: identity.agentClientId, factory: identity }, instance)
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it.each(['personal', 'groupChat', 'channel'])('recognizes the signed Agentic User document shape in %s', scope => {
  const attachment = { name: 'example.csv', contentType: 'application/vnd.microsoft.teams.file.download.info',
    contentUrl: url, content: { uniqueId: 'file-id', fileType: 'csv' } }
  const recipient = { id: identity.agentUserId }
  const activity = teamsActivitySchema.parse({ type: 'message', id: 'message', serviceUrl: 'https://smba.trafficmanager.net/amer/',
    channelId: 'msteams', conversation: { id: 'conversation', conversationType: scope },
    from: { id: 'sender', aadObjectId: 'b76b65f6-50b4-446e-9a0c-f6fb53ea7efc' }, recipient,
    text: '<at>Agent</at>', entities: [{ type: 'mention', mentioned: recipient, text: '<at>Agent</at>' }],
    attachments: [attachment, { ...attachment, contentUrl: 'https://untrusted.example/file' }],
  })
  expect(teamsIncomingMessage(activity, true)?.files).toEqual([{ name: attachment.name, url }])
  expect(teamsIncomingMessage(activity)).toBeUndefined()
})

it('resolves the share using the active agent’s Graph token and follows the OneDrive redirect without credentials', async () => {
  const ready = vi.spyOn(instance, 'assertCanSend').mockResolvedValue(undefined)
  const token = vi.spyOn(TeamsFactorySender.prototype, 'token').mockResolvedValue('graph-token')
  const destination = 'https://tenant.sharepoint.com/download/item'
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.redirect(destination, 302)).mockResolvedValueOnce(new Response('csv bytes'))
  vi.stubGlobal('fetch', fetch)
  expect(await (await api.fetchSharedFile(url)).text()).toBe('csv bytes')
  expect(ready).toHaveBeenCalledOnce()
  expect(token).toHaveBeenCalledWith('files')
  expect(fetch.mock.calls[0]).toEqual(['https://graph.microsoft.com/v1.0/shares/u!' + Buffer.from(url).toString('base64url') + '/driveItem/content',
    expect.objectContaining({ headers: { Authorization: 'Bearer graph-token' }, redirect: 'manual' })])
  expect(fetch.mock.calls[1][0]).toBe(destination)
  expect(fetch.mock.calls[1][1]?.headers).toBeUndefined()
})

it('restricts sharing URLs and rejects a disabled sender before requesting a token', async () => {
  const ready = vi.spyOn(instance, 'assertCanSend').mockRejectedValue(new Error('disabled'))
  const token = vi.spyOn(TeamsFactorySender.prototype, 'token')
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
  await expect(api.fetchSharedFile('https://untrusted.example/file')).rejects.toThrow('Invalid')
  expect(ready).not.toHaveBeenCalled()
  await expect(api.fetchSharedFile(url)).rejects.toThrow('disabled')
  expect(token).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled()
})

it('reports a refusal of the authenticated share link without exposing its URL', async () => {
  vi.spyOn(instance, 'assertCanSend').mockResolvedValue(undefined)
  const token = vi.spyOn(TeamsFactorySender.prototype, 'token').mockResolvedValueOnce('graph-token')
  const fetch = vi.fn().mockResolvedValue(Response.json({ error: { message: 'sensitive sharing URL' } }, { status: 403 }))
  vi.stubGlobal('fetch', fetch)
  await expect(api.fetchSharedFile(url)).rejects.toThrow('Microsoft Graph denied this agent access to the file link supplied by Teams.')
  expect(token).toHaveBeenCalledExactlyOnceWith('files')
  expect(fetch).toHaveBeenCalledOnce()
})
