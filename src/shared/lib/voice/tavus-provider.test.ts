import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AGENT_CAPABILITIES } from '../config/capability-policy-schema'
import type { AppSettings } from '../config/settings'
import { TavusVoiceProvider } from './tavus-provider'

const provider = new TavusVoiceProvider()
const settings = {
  apiKeys: { tavusApiKey: 'host-only' },
  voice: { connections: { tavus: { palId: 'p1', faceId: 'r1' } } },
} as AppSettings
const create = () => provider.createLiveSession(undefined, [{ role: 'user', content: 'recent words' }], {
  name: 'Ada', instructions: 'private instructions', capabilityPolicies: DEFAULT_AGENT_CAPABILITIES,
}, { settings })

describe('Tavus', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('checks the key without creating anything and only lists ready avatars and voices', async () => {
    const api = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(Response.json({ data: [
        { face_id: 'r1', face_name: 'Ada', status: 'completed', preview: 'private' },
        { face_id: 'r2', status: 'started' },
      ] }))
      .mockResolvedValueOnce(Response.json({ data: [{ voice_id: 'v1', voice_name: 'Ivy', status: 'completed' }] }))
    expect(await provider.validateKey('key')).toEqual({ valid: true })
    expect(await provider.catalog('key')).toEqual({ faces: [{ id: 'r1', name: 'Ada' }], voices: [{ id: 'v1', name: 'Ivy' }] })
    expect(api.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  })

  it('includes later catalog pages and still offers avatar voices without the voices API', async () => {
    const api = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ total_count: 2, data: [{ face_id: 'r1', status: 'started' }] }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ total_count: 2, data: [{ face_id: 'r2', status: 'completed' }] }))
    expect(await provider.catalog('key')).toEqual({ faces: [{ id: 'r2', name: 'r2' }], voices: [] })
    expect(api.mock.calls[2][0]).toBe('https://tavusapi.com/v2/faces?limit=100&page=2')
  })

  it('cleans up a failed attachment without disclosing the upstream error', async () => {
    const api = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ pal_id: 'p2' }))
      .mockResolvedValueOnce(Response.json({ tool_id: 't2' }))
      .mockResolvedValueOnce(new Response('private error', { status: 403 }))
      .mockResolvedValue(new Response(null, { status: 204 }))
    await expect(provider.prepareConnection('key', { faceId: 'r1' })).rejects.toThrow('Check your Tavus API key and account permissions.')
    expect(api.mock.calls.slice(-2).map(([url, init]) => [url, init?.method])).toEqual([
      ['https://tavusapi.com/v2/pals/p2', 'DELETE'], ['https://tavusapi.com/v2/tools/t2', 'DELETE'],
    ])
  })

  it('binds the selected PAL to a private room with a limited lifetime', async () => {
    const api = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
      conversation_id: 'c1', conversation_url: 'https://tavus.daily.co/c1', meeting_token: 'temporary',
      room_url: 'https://maker.tavus.io/room/c1', other: 'private',
    }))
    expect(await create()).toEqual({
      session: { id: 'c1' }, transport: { type: 'daily', url: 'https://tavus.daily.co/c1', token: 'temporary', toolName: 'gamut_agent_p1' },
    })
    const [url, init] = api.mock.calls[0]
    expect(url).toBe('https://tavusapi.com/v2/conversations')
    expect(init?.headers).toMatchObject({ 'x-api-key': 'host-only' })
    expect(JSON.parse(String(init?.body))).toMatchObject({
      pal_id: 'p1', face_id: 'r1', require_auth: true, max_participants: 2,
      properties: { enable_recording: false, max_call_duration: 3600, participant_left_timeout: 10 },
      conversational_context: expect.stringContaining('recent words'),
    })
    expect(init?.body).not.toMatch(/private instructions|participant_tags|memory_stores/)
  })

  it.each([
    { conversation_url: 'https://tavus.daily.co/c1' },
    { conversation_url: 'https://tavus.daily.co.example.com/c1', meeting_token: 'temporary' },
  ])('ends a room with an unusable join response', async room => {
    const api = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ conversation_id: 'c1', ...room }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(create()).rejects.toThrow('private video room')
    expect(api).toHaveBeenLastCalledWith('https://tavusapi.com/v2/conversations/c1/end', expect.objectContaining({ method: 'POST' }))
  })
})
