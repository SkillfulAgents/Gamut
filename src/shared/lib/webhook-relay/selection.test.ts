import { describe, expect, it } from 'vitest'
import { environmentChoosesRelay, resolveWebhookRelay, sameSelection, webhookRelaySelectionFromEnv } from './selection'

describe('resolveWebhookRelay', () => {
  it('runs the platform relay when nothing chooses another', () => {
    expect(resolveWebhookRelay({}, undefined)).toEqual({ source: 'default', selection: { provider: 'platform' } })
    expect(resolveWebhookRelay({ WEBHOOK_RELAY_PROVIDER: '  ' }, undefined)).toEqual({ source: 'default', selection: { provider: 'platform' } })
  })

  it('runs what the admin saved', () => {
    expect(resolveWebhookRelay({}, { provider: 'none' })).toEqual({ source: 'settings', selection: { provider: 'none' } })
    expect(resolveWebhookRelay({}, { provider: 'local', publicUrl: 'https://hooks.example.com/', port: 9000 })).toEqual({
      source: 'settings',
      selection: { provider: 'local', config: { publicUrl: 'https://hooks.example.com', port: 9000, host: '0.0.0.0' } },
    })
  })

  it('lets the environment override the saved setting whole', () => {
    const env = { WEBHOOK_RELAY_PROVIDER: 'local', WEBHOOK_RELAY_PUBLIC_URL: 'https://env.example.com' }
    expect(resolveWebhookRelay(env, { provider: 'none' })).toEqual({
      source: 'environment',
      selection: { provider: 'local', config: { publicUrl: 'https://env.example.com', port: 47901, host: '0.0.0.0' } },
    })
    expect(resolveWebhookRelay({ WEBHOOK_RELAY_PROVIDER: 'platform' }, { provider: 'local', publicUrl: 'https://x.test' }))
      .toEqual({ source: 'environment', selection: { provider: 'platform' } })
    expect(environmentChoosesRelay(env)).toBe(true)
    expect(environmentChoosesRelay({ WEBHOOK_RELAY_PUBLIC_URL: 'https://only-a-url.test' })).toBe(false)
  })

  it('reports a saved local relay it can\'t set up, rather than running another', () => {
    expect(resolveWebhookRelay({}, { provider: 'local' })).toMatchObject({
      source: 'settings',
      selection: { provider: 'invalid', asked: 'local', error: expect.stringContaining('public URL') },
    })
  })
})

describe('webhookRelaySelectionFromEnv', () => {
  it('reads the local relay\'s listener settings, normalizing the URL', () => {
    expect(webhookRelaySelectionFromEnv({
      WEBHOOK_RELAY_PROVIDER: 'Local', WEBHOOK_RELAY_PUBLIC_URL: ' https://example.com/gamut/hooks-in//', WEBHOOK_RELAY_PORT: '8080', WEBHOOK_RELAY_HOST: '127.0.0.1',
    })).toEqual({ provider: 'local', config: { publicUrl: 'https://example.com/gamut/hooks-in', port: 8080, host: '127.0.0.1' } })
  })

  it.each([
    [{ WEBHOOK_RELAY_PROVIDER: 'local' }, 'needs WEBHOOK_RELAY_PUBLIC_URL'],
    [{ WEBHOOK_RELAY_PROVIDER: 'local', WEBHOOK_RELAY_PUBLIC_URL: 'hooks.example.com' }, 'is not a URL'],
    [{ WEBHOOK_RELAY_PROVIDER: 'local', WEBHOOK_RELAY_PUBLIC_URL: 'ftp://hooks.example.com' }, 'http(s)'],
    [{ WEBHOOK_RELAY_PROVIDER: 'local', WEBHOOK_RELAY_PUBLIC_URL: 'https://u:p@hooks.example.com' }, 'credentials'],
    [{ WEBHOOK_RELAY_PROVIDER: 'local', WEBHOOK_RELAY_PUBLIC_URL: 'https://hooks.example.com/?a=1' }, 'query or fragment'],
    [{ WEBHOOK_RELAY_PROVIDER: 'local', WEBHOOK_RELAY_PUBLIC_URL: 'https://hooks.example.com', WEBHOOK_RELAY_PORT: '70000' }, 'WEBHOOK_RELAY_PORT'],
    [{ WEBHOOK_RELAY_PROVIDER: 'ngrok' }, 'WEBHOOK_RELAY_PROVIDER'],
  ])('refuses %o, saying why', (env, why) => {
    const selection = webhookRelaySelectionFromEnv(env)
    expect(selection?.provider).toBe('invalid')
    expect(selection?.provider === 'invalid' && selection.error).toContain(why)
  })
})

describe('sameSelection', () => {
  it('tells a change that needs a new relay from one that doesn\'t', () => {
    const local = { provider: 'local' as const, config: { publicUrl: 'https://a.test', port: 1, host: 'h' } }
    expect(sameSelection(local, { provider: 'local', config: { publicUrl: 'https://a.test', port: 1, host: 'h' } })).toBe(true)
    expect(sameSelection(local, { provider: 'local', config: { publicUrl: 'https://a.test', port: 2, host: 'h' } })).toBe(false)
    expect(sameSelection({ provider: 'platform' }, { provider: 'none' })).toBe(false)
  })
})
