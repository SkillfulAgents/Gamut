// @libsql-must-pass
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSettings, mutateSettings } from '@shared/lib/config/settings'
import { createTestDatabase, type TestDatabase } from '@shared/lib/db/testing/create-test-database'
import { getVoiceProvider } from '@shared/lib/voice'
import type { VoiceConnectionView } from '@shared/lib/voice/connection-types'
import app from './index'

let handle: TestDatabase
let testDb: TestDatabase['db']
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

const json = async (response: Response | Promise<Response>) => (await response).json()
const save = (id: string, body: unknown) => app.request(`/api/voice/connections/${id}`, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})
async function connection(id: string): Promise<VoiceConnectionView> {
  const { connections } = await json(app.request('/api/voice/connections')) as { connections: VoiceConnectionView[] }
  return connections.find((entry) => entry.id === id)!
}

/** Settings → Voice's connections through the real app: one listing, one checked save per connection. */
describe('voice connections', () => {
  beforeEach(async () => {
    handle = await createTestDatabase()
    testDb = handle.db
    vi.stubEnv('DEEPGRAM_API_KEY', '')
    vi.stubEnv('OPENAI_API_KEY', '')
    vi.stubEnv('TAVUS_API_KEY', '')
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await handle.close()
  })

  it('lists every connection with what it can take, what it needs, and where its key comes from', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-from-env')
    const { connections } = await json(app.request('/api/voice/connections')) as { connections: VoiceConnectionView[] }
    // Local, which runs models of its own, has its own suite (voice-local.test.ts).
    expect(connections.filter((connection) => connection.id !== 'local')).toEqual([
      {
        id: 'deepgram', name: 'Deepgram',
        roles: { stt: { ready: false, reason: 'Requires API key' }, tts: { ready: false, reason: 'Requires API key' } },
        credential: { source: 'none', envVar: 'DEEPGRAM_API_KEY' },
      },
      {
        id: 'openai', name: 'OpenAI',
        roles: { stt: { ready: true }, tts: { ready: true }, conversation: { ready: true } },
        credential: { source: 'env', envVar: 'OPENAI_API_KEY' },
      },
      {
        // Signs in instead of taking a key.
        id: 'platform', name: 'Platform',
        roles: { stt: { ready: false, reason: 'Sign in required' }, tts: { ready: false, reason: 'Sign in required' }, conversation: { ready: false, reason: 'Sign in required' } },
      },
      {
        id: 'tavus', name: 'Tavus',
        roles: { conversation: { ready: false, reason: 'Requires API key' } },
        credential: { source: 'none', envVar: 'TAVUS_API_KEY' },
      },
    ])
    expect(JSON.stringify(connections)).not.toContain('sk-from-env')
  })

  it('loads avatars on demand and accepts only a key or an avatar on video connections', async () => {
    const catalog = () => app.request('/api/voice/connections/tavus/avatars')
    const avatar = { faceId: 'r1' }
    const api = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'))
    expect((await catalog()).status).toBe(400)
    expect((await app.request('/api/voice/connections/local/avatars')).status).toBe(400)
    expect((await save('tavus', { avatar })).status).toBe(400)
    expect((await save('tavus', { apiKey: 'key', avatar })).status).toBe(400)
    expect((await save('tavus', { avatar: { ...avatar, palId: 'untrusted' } })).status).toBe(400)
    expect((await save('tavus', { ttsVoice: 'v1' })).status).toBe(400)
    expect((await save('deepgram', { avatar })).status).toBe(400)
    expect(api).not.toHaveBeenCalled()

    api.mockResolvedValueOnce(Response.json({ data: [] }))
    expect((await save('tavus', { apiKey: 'server-key' })).status).toBe(200)
    expect(await connection('tavus')).toMatchObject({ avatar: null, roles: { conversation: { ready: false, reason: 'Set up an avatar' } } })
    expect(api).toHaveBeenCalledTimes(1)
    api.mockResolvedValueOnce(Response.json({ data: [{ face_id: 'r1', face_name: 'Ada', status: 'completed' }] }))
      .mockResolvedValueOnce(Response.json({ data: [] }))
    expect(await json(catalog())).toEqual({ faces: [{ id: 'r1', name: 'Ada' }], voices: [] })
    expect((await save('tavus', { apiKey: null })).status).toBe(200)
    expect((await connection('tavus')).avatar).toBeUndefined()
  })

  it('provisions Tavus once on explicit setup and only offers it to video clients', async () => {
    await mutateSettings(s => {
      s.apiKeys = { tavusApiKey: 'private-key', deepgramApiKey: 'dg' }
      s.voice = { routing: { stt: 'deepgram', tts: 'deepgram', conversation: 'tavus' } }
    })
    const status = async () => (await app.request('/api/voice/configured')).json()
    const request = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ pal_id: 'p1' }))
      .mockResolvedValueOnce(Response.json({ tool_id: 't1' }))
      .mockResolvedValueOnce(Response.json({}))
    const setup = () => save('tavus', { avatar: { faceId: 'r1', voiceId: 'v1' } })
    expect((await status()).capabilities.videoConversation).toBeUndefined()
    expect(request).not.toHaveBeenCalled()
    const view = await json(setup())
    expect(view).toMatchObject({ avatar: { faceId: 'r1', voiceId: 'v1' }, roles: { conversation: { ready: true } } })
    expect(JSON.stringify(view)).not.toMatch(/palId|private-key/)
    expect((await getSettings()).voice?.connections?.tavus?.palId).toBe('p1')
    expect((await setup()).status).toBe(200)
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      'https://tavusapi.com/v2/pals', 'https://tavusapi.com/v2/tools', 'https://tavusapi.com/v2/pals/p1/tools',
    ])
    const bodies = request.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))
    expect(bodies[0]).toMatchObject({ default_face_id: 'r1', layers: { tts: { voice_id: 'v1' } } })
    expect(bodies[1]).toMatchObject({ name: 'gamut_agent_p1', delivery: { app_message: true }, on_resolve: 'generate_response' })
    expect(bodies[2]).toEqual({ tool_ids: ['t1'] })
    const configured = await status()
    expect(configured).toMatchObject({
      configured: true, supportsTts: false, sttProtocol: 'deepgram', conversationEngine: null,
      capabilities: { stt: true, tts: true, conversation: null, videoConversation: 'tavus' },
    })
    expect(JSON.stringify(configured)).not.toMatch(/private-key|palId|faceId|voiceId/)
    expect(await json(app.request('/api/stt/configured'))).toMatchObject({
      configured: true, conversationEngine: null, supportsTts: false, sttProtocol: 'deepgram',
    })
    await mutateSettings(s => { s.voice = { ...s.voice, routing: { stt: null, tts: null, conversation: 'tavus' } } })
    expect(await status()).toMatchObject({
      configured: false, conversationEngine: null, supportsTts: false,
      capabilities: { stt: false, tts: false, conversation: null, videoConversation: 'tavus' },
    })
    expect((await app.request('/api/voice/token?provider=tavus')).status).toBe(400)
    request.mockResolvedValueOnce(Response.json({ data: [] }))
    const change = await save('tavus', { apiKey: 'other-account' })
    expect(await json(change.clone())).toMatchObject({ avatar: null, roles: { conversation: { ready: false, reason: 'Set up an avatar' } } })
    expect(change.status).toBe(200)
    expect((await status()).capabilities.videoConversation).toBeUndefined()
  })

  it('discards a new PAL and tool if the key changes during setup', async () => {
    await mutateSettings(s => { s.apiKeys = { tavusApiKey: 'first-account' } })
    const attach = Promise.withResolvers<Response>()
    const api = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ pal_id: 'p1' }))
      .mockResolvedValueOnce(Response.json({ tool_id: 't1' }))
      .mockReturnValueOnce(attach.promise)
      .mockResolvedValue(new Response(null, { status: 204 }))
    const saving = save('tavus', { avatar: { faceId: 'r1' } })
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(3))
    await mutateSettings(s => { s.apiKeys = { tavusApiKey: 'second-account' } })
    attach.resolve(Response.json({}))
    expect((await saving).status).toBe(409)
    expect(api.mock.calls.slice(3)).toEqual(['pals/p1', 'tools/t1'].map(path => [
      'https://tavusapi.com/v2/' + path,
      expect.objectContaining({ method: 'DELETE', headers: expect.objectContaining({ 'x-api-key': 'first-account' }) }),
    ]))
  })

  it('keeps avatar changes local and updates the same Tavus voice in place', async () => {
    await mutateSettings(s => {
      s.apiKeys = { tavusApiKey: 'private-key' }
      s.voice = { connections: { tavus: { palId: 'p1', faceId: 'r1' } } }
    })
    const edit = (voiceId?: string) => save('tavus', { avatar: { faceId: 'r2', voiceId } })
    const api = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'))
    const local = { faceId: 'r2' }
    expect((await json(edit())).avatar).toEqual(local)
    expect(api).not.toHaveBeenCalled()
    const start = Promise.withResolvers<Response>()
    api.mockReturnValueOnce(start.promise).mockResolvedValueOnce(Response.json({ pal_id: 'p1' }))
    const firstVoice = edit('v1')
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1))
    expect((await edit('v2')).status).toBe(409)
    start.resolve(Response.json({ pal_id: 'p1', layers: {} }))
    expect((await json(firstVoice)).avatar).toEqual({ ...local, voiceId: 'v1' })
    api.mockResolvedValueOnce(Response.json({ pal_id: 'p1', layers: { tts: { voice_id: 'v1' } } }))
      .mockResolvedValueOnce(Response.json({ pal_id: 'p1' }))
      .mockResolvedValueOnce(Response.json({ pal_id: 'p1', layers: { tts: { voice_id: 'v2' } } }))
      .mockResolvedValueOnce(Response.json({ pal_id: 'p1' }))
    expect((await json(edit('v2'))).avatar).toEqual({ ...local, voiceId: 'v2' })
    expect((await json(edit())).avatar).toEqual(local)
    expect(api.mock.calls.every(([url]) => url === 'https://tavusapi.com/v2/pals/p1')).toBe(true)
    expect(api.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'PATCH', 'GET', 'PATCH', 'GET', 'PATCH'])
    expect(api.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      [{ op: 'add', path: '/layers/tts', value: { voice_id: 'v1' } }],
      [{ op: 'add', path: '/layers/tts/voice_id', value: 'v2' }],
      [{ op: 'remove', path: '/layers/tts/voice_id' }],
    ])
    // A rejected voice edit must leave the saved selection and tool in place.
    api.mockResolvedValueOnce(Response.json({ pal_id: 'p1', layers: { tts: {} } }))
      .mockResolvedValueOnce(new Response('private error', { status: 409 }))
    expect((await edit('v3')).status).toBe(502)
    expect((await json(edit())).avatar).toEqual(local)
    expect(api).toHaveBeenCalledTimes(8)
  })

  it('tries a new key with the vendor before storing it, and stores nothing it refuses', async () => {
    const validate = vi.spyOn(getVoiceProvider('deepgram'), 'validateKey').mockResolvedValue({ valid: false, error: 'Invalid API key' })
    const refused = await save('deepgram', { apiKey: ' dg-wrong ' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'Invalid API key' })
    expect(validate).toHaveBeenCalledWith('dg-wrong')
    expect((await getSettings()).apiKeys?.deepgramApiKey).toBeUndefined()

    validate.mockRejectedValue(new Error('socket hang up'))
    const unreachable = await save('deepgram', { apiKey: 'dg-key' })
    expect(unreachable.status).toBe(502)
    expect(await unreachable.json()).toEqual({ error: 'Could not check the key with Deepgram: socket hang up' })

    validate.mockResolvedValue({ valid: true })
    const saved = await save('deepgram', { apiKey: 'dg-key' })
    expect(saved.status).toBe(200)
    const view = await saved.json()
    expect(view).toMatchObject({ id: 'deepgram', credential: { source: 'settings' }, roles: { stt: { ready: true }, tts: { ready: true } } })
    expect(JSON.stringify(view)).not.toContain('dg-key')
    expect((await getSettings()).apiKeys?.deepgramApiKey).toBe('dg-key')

    await mutateSettings((settings) => { settings.voice = { routing: { stt: 'deepgram', tts: null, conversation: null } } })
    expect(await json(app.request('/api/voice/configured'))).toMatchObject({ capabilities: { stt: true }, sttProvider: 'deepgram' })

    // Removing it needs no check.
    validate.mockClear()
    expect((await save('deepgram', { apiKey: null })).status).toBe(200)
    expect(validate).not.toHaveBeenCalled()
    expect((await connection('deepgram')).credential).toEqual({ source: 'none', envVar: 'DEEPGRAM_API_KEY' })
    expect((await getSettings()).apiKeys?.deepgramApiKey).toBeUndefined()
  })

  it('takes only the fields a connection has', async () => {
    // Platform signs in: there is no key to save.
    expect((await save('platform', { apiKey: 'sk-anything' })).status).toBe(400)
    expect((await save('deepgram', { model: 'nova-3' })).status).toBe(400)
    expect((await save('deepgram', 'not an object')).status).toBe(400)
    expect((await save('elevenlabs', {})).status).toBe(404)
    expect((await getSettings()).apiKeys?.openaiApiKey).toBeUndefined()
  })

  it('keeps a default voice per connection, one it offers', async () => {
    const refused = await save('deepgram', { ttsVoice: 'marin' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({ error: 'Deepgram does not offer that voice.' })

    expect((await save('deepgram', { ttsVoice: 'aura-2-luna-en' })).status).toBe(200)
    expect((await save('openai', { ttsVoice: 'cedar' })).status).toBe(200)
    expect((await getSettings()).voice?.connections).toEqual({ deepgram: { ttsVoice: 'aura-2-luna-en' }, openai: { ttsVoice: 'cedar' } })
  })

  it('a routing edit keeps each connection\'s default voice', async () => {
    vi.stubEnv('DEEPGRAM_API_KEY', 'dg-env')
    await mutateSettings((settings) => { settings.voice = { routing: { stt: 'deepgram', tts: 'deepgram', conversation: 'chained' } } })
    expect((await save('deepgram', { ttsVoice: 'aura-2-luna-en' })).status).toBe(200)

    const routed = await app.request('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice: { routing: { conversation: null } } }),
    })
    expect(routed.status).toBe(200)
    expect((await getSettings()).voice?.connections?.deepgram).toEqual({ ttsVoice: 'aura-2-luna-en' })
    expect(await json(app.request('/api/voice/configured'))).toMatchObject({ defaultVoice: 'aura-2-luna-en' })
  })
})
