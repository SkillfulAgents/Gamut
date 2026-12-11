import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const platformToken = vi.hoisted(() => ({ current: 'platform-token' as string | null }))
vi.mock('@shared/lib/services/platform-auth-service', () => ({ platformAccessTokenFrom: () => platformToken.current }))
vi.mock('@shared/lib/platform-auth/config', () => ({ getPlatformProxyBaseUrl: () => 'https://proxy.example.test' }))

import { configuredDecisionProviderFrom, getDecisionProvider, type DecisionRequest } from './index'

const request: DecisionRequest = {
  state: { customer_tier: 'enterprise', ticket: 'My checkout page shows a blank screen after I click Pay.' },
  questions: {
    is_bug: { type: 'yesno', instructions: 'Is the customer reporting a software defect?' },
    team: {
      type: 'choice',
      instructions: 'Which team should own this ticket?',
      options: { payments: 'Checkout and billing issues.', frontend: 'Rendering issues.' },
    },
    urgency: { type: 'score', instructions: 'How urgent is this ticket?', levels: ['Can wait', 'This week', 'Blocking revenue'] },
  },
}
const isBugOnly: DecisionRequest = { ...request, questions: { is_bug: request.questions.is_bug } }

const settings = { apiKeys: { openaiDecisionApiKey: 'oai-key' } }
const calls: Array<{ url: string; auth: string | null; body: unknown }> = []

function respond(status: number, body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) })
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  }))
}

beforeEach(() => {
  calls.length = 0
  platformToken.current = 'platform-token'
  for (const name of ['OPENAI_API_KEY', 'OPENAI_DECISION_API_KEY', 'TYPESAFE_API_KEY', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) vi.stubEnv(name, '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('OpenAI', () => {
  it('sends named questions with the state as text and normalizes the answers', async () => {
    respond(200, {
      answers: [
        { type: 'predicate', name: 'is_bug', probability: 0.92 },
        {
          type: 'choice',
          name: 'team',
          choice: 'payments',
          probabilities: [{ value: 'payments', probability: 0.95 }, { value: 'frontend', probability: 0.05 }],
          confidence: 0.93,
        },
        {
          type: 'score',
          name: 'urgency',
          score: 1.1,
          probabilities: [
            { value: 0, label: 'Can wait', probability: 0.1 },
            { value: 1, label: 'This week', probability: 0.7 },
            { value: 2, label: 'Blocking revenue', probability: 0.2 },
          ],
          confidence: 0.55,
        },
      ],
    })

    const answers = await getDecisionProvider('openai').decideFrom(settings, request)

    expect(calls).toEqual([{
      url: 'https://api.openai.com/v1/decisions',
      auth: 'Bearer oai-key',
      body: {
        model: 'gpt-6-luna',
        input: JSON.stringify(request.state),
        questions: [
          { type: 'predicate', name: 'is_bug', instructions: 'Is the customer reporting a software defect?' },
          {
            type: 'choice',
            name: 'team',
            instructions: 'Which team should own this ticket?',
            choices: [
              { value: 'payments', description: 'Checkout and billing issues.' },
              { value: 'frontend', description: 'Rendering issues.' },
            ],
          },
          {
            type: 'score',
            name: 'urgency',
            instructions: 'How urgent is this ticket?',
            levels: [{ label: 'Can wait' }, { label: 'This week' }, { label: 'Blocking revenue' }],
          },
        ],
      },
    }])
    expect(answers).toEqual({
      is_bug: { type: 'yesno', probability: 0.92 },
      team: { type: 'choice', choice: 'payments', confidence: 0.93, probabilities: { payments: 0.95, frontend: 0.05 } },
      urgency: { type: 'score', score: 1.1, confidence: 0.55, probabilities: [0.1, 0.7, 0.2] },
    })
  })

  it("does not use OpenAI voice's key, saved or from the environment", () => {
    const provider = getDecisionProvider('openai')
    vi.stubEnv('OPENAI_API_KEY', 'voice-env-key')
    const voiceOnly = { apiKeys: { openaiApiKey: 'voice-key' } }

    expect(provider.apiKeyStatusFrom(voiceOnly)).toEqual({ isConfigured: false, source: 'none' })
    expect(provider.effectiveApiKeyFrom(voiceOnly)).toBeFalsy()

    vi.stubEnv('OPENAI_DECISION_API_KEY', 'decision-env-key')
    expect(provider.apiKeyStatusFrom(voiceOnly)).toEqual({ isConfigured: true, source: 'env' })
    expect(provider.effectiveApiKeyFrom(voiceOnly)).toBe('decision-env-key')
  })

  it('keeps a refusal as refused instead of probability 0', async () => {
    respond(200, { answers: [{ type: 'refusal', name: 'is_bug' }] })

    expect(await getDecisionProvider('openai').decideFrom(settings, isBugOnly)).toEqual({ is_bug: { type: 'refused' } })
  })

  it('fills a skipped score level with 0', async () => {
    respond(200, { answers: [{ type: 'score', name: 'urgency', score: 2, confidence: 0.9, probabilities: [{ value: 0, probability: 0.1 }, { value: 2, probability: 0.9 }] }] })

    const answers = await getDecisionProvider('openai').decideFrom(settings, { ...request, questions: { urgency: request.questions.urgency } })

    expect(answers.urgency).toEqual({ type: 'score', score: 2, confidence: 0.9, probabilities: [0.1, 0, 0.9] })
  })

  it('fills a skipped top score level with 0', async () => {
    respond(200, { answers: [{ type: 'score', name: 'urgency', score: 0.1, confidence: 0.9, probabilities: [{ value: 0, probability: 0.9 }, { value: 1, probability: 0.1 }] }] })

    const answers = await getDecisionProvider('openai').decideFrom(settings, { ...request, questions: { urgency: request.questions.urgency } })

    expect(answers.urgency).toEqual({ type: 'score', score: 0.1, confidence: 0.9, probabilities: [0.9, 0.1, 0] })
  })

  it('throws when a question comes back without an answer', async () => {
    respond(200, { answers: [{ type: 'predicate', name: 'is_bug', probability: 0.4 }] })

    await expect(getDecisionProvider('openai').decideFrom(settings, request)).rejects.toThrow('missing answers for: team, urgency')
  })

  it('gives up on a hung request after the timeout without retrying', async () => {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new DOMException('The operation timed out.', 'TimeoutError')))
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      const signal = init.signal!
      if (signal.aborted) reject(signal.reason)
      signal.addEventListener('abort', () => reject(signal.reason))
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(getDecisionProvider('openai').decideFrom(settings, request)).rejects.toThrow('OpenAI decision request timed out after 10s')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not retry a rejected request', async () => {
    respond(400, { error: { message: 'Unknown model' } })

    await expect(getDecisionProvider('openai').decideFrom(settings, request)).rejects.toThrow('OpenAI decision request failed (400)')
    expect(calls).toHaveLength(1)
  })
})

const systemOneQuestions = {
  is_bug: { type: 'noul', instructions: 'Is the customer reporting a software defect?' },
  team: {
    type: 'choice',
    instructions: 'Which team should own this ticket?',
    criteria: { payments: 'Checkout and billing issues.', frontend: 'Rendering issues.' },
  },
  urgency: { type: 'score', instructions: 'How urgent is this ticket?', criteria: ['Can wait', 'This week', 'Blocking revenue'] },
}

const systemOneAnswers = {
  is_bug: { type: 'noul', noul: 0.96 },
  team: { type: 'choice', choice: 'payments', confidence: 0.67, probabilities: { payments: 0.78, frontend: 0.22 } },
  urgency: { type: 'score', score: 1.99, confidence: 0.99, legend: { 0: 'Can wait', 1: 'This week', 2: 'Blocking revenue' }, probabilities: { 0: 0, 1: 0.01, 2: 0.99 } },
}

const systemOneNormalized = {
  is_bug: { type: 'yesno', probability: 0.96 },
  team: { type: 'choice', choice: 'payments', confidence: 0.67, probabilities: { payments: 0.78, frontend: 0.22 } },
  urgency: { type: 'score', score: 1.99, confidence: 0.99, probabilities: [0, 0.01, 0.99] },
}

describe('TypeSafe', () => {
  it('sends System One to the TypeSafe API and normalizes the answers', async () => {
    respond(200, { model: 'jev-1.13.0', answers: systemOneAnswers, usage: { input_tokens: 296, output_tokens: 20 } })

    const answers = await getDecisionProvider('typesafe').decideFrom({ apiKeys: { typesafeApiKey: 'ts-key' } }, request)

    expect(calls).toEqual([{
      url: 'https://api.typesafe.ai/v1/systemone',
      auth: 'Bearer ts-key',
      body: { model: 'jev-latest', state: request.state, questions: systemOneQuestions },
    }])
    expect(answers).toEqual(systemOneNormalized)
  })
})

describe('Cloudflare', () => {
  const cloudflare = { apiKeys: { cloudflareApiToken: 'cf-token', cloudflareAccountId: 'acct-1' } }

  it('calls the Workers AI model URL and unwraps the result envelope', async () => {
    respond(200, { result: { answers: systemOneAnswers }, success: true, errors: [], messages: [] })

    const answers = await getDecisionProvider('cloudflare').decideFrom(cloudflare, request)

    expect(calls).toEqual([{
      url: 'https://api.cloudflare.com/client/v4/accounts/acct-1/ai/run/@cf/cloudflare/clef',
      auth: 'Bearer cf-token',
      body: { model: 'clef', state: request.state, questions: systemOneQuestions },
    }])
    expect(answers).toEqual(systemOneNormalized)
  })

  it('shows a saved token as saved, and asks for the account ID when called', async () => {
    const tokenOnly = { apiKeys: { cloudflareApiToken: 'cf-token' } }
    const provider = getDecisionProvider('cloudflare')

    expect(provider.apiKeyStatusFrom(tokenOnly)).toEqual({ isConfigured: true, source: 'settings' })
    await expect(provider.decideFrom(tokenOnly, request)).rejects.toThrow('Enter your Cloudflare account ID first.')
    expect(await provider.validateKey('cf-token', tokenOnly)).toEqual({ valid: false, error: 'Enter your Cloudflare account ID first.' })
  })

  it('fills a skipped score level with 0', async () => {
    respond(200, { result: { answers: { urgency: { type: 'score', score: 2, confidence: 0.9, probabilities: { 0: 0.1, 2: 0.9 } } } } })

    const answers = await getDecisionProvider('cloudflare').decideFrom(cloudflare, { ...request, questions: { urgency: request.questions.urgency } })

    expect(answers.urgency).toEqual({ type: 'score', score: 2, confidence: 0.9, probabilities: [0.1, 0, 0.9] })
  })

  it('fills a skipped top score level with 0', async () => {
    respond(200, { result: { answers: { urgency: { type: 'score', score: 0.1, confidence: 0.9, probabilities: { 0: 0.9, 1: 0.1 } } } } })

    const answers = await getDecisionProvider('cloudflare').decideFrom(cloudflare, { ...request, questions: { urgency: request.questions.urgency } })

    expect(answers.urgency).toEqual({ type: 'score', score: 0.1, confidence: 0.9, probabilities: [0.9, 0.1, 0] })
  })
})

describe('Platform', () => {
  it('sends the OpenAI request to the platform proxy with the platform token', async () => {
    respond(200, { answers: [{ type: 'predicate', name: 'is_bug', probability: 0.9 }] })

    const answers = await getDecisionProvider('platform').decideFrom({}, isBugOnly)

    expect(calls.map(call => [call.url, call.auth, (call.body as { model: string }).model])).toEqual([
      ['https://proxy.example.test/v1/openai/decisions', 'Bearer platform-token', 'gpt-6-luna'],
    ])
    expect(answers).toEqual({ is_bug: { type: 'yesno', probability: 0.9 } })
  })
})

describe('configuredDecisionProviderFrom', () => {
  it('uses Platform when no provider is picked', () => {
    expect(configuredDecisionProviderFrom({})?.id).toBe('platform')
  })

  it('is null when no provider is picked and the user is not signed in to Gamut', () => {
    platformToken.current = null

    expect(configuredDecisionProviderFrom({})).toBeNull()
  })

  it('is null when the picked provider has no key', () => {
    expect(configuredDecisionProviderFrom({ decision: { provider: 'openai' } })).toBeNull()
    expect(configuredDecisionProviderFrom({ decision: { provider: 'openai' }, ...settings })?.id).toBe('openai')
  })

  it('needs both a token and an account ID for Cloudflare', () => {
    const decision = { provider: 'cloudflare' as const }

    expect(configuredDecisionProviderFrom({ decision, apiKeys: { cloudflareApiToken: 'cf-token' } })).toBeNull()
    expect(configuredDecisionProviderFrom({ decision, apiKeys: { cloudflareAccountId: 'acct-1' } })).toBeNull()
    expect(configuredDecisionProviderFrom({ decision, apiKeys: { cloudflareApiToken: 'cf-token', cloudflareAccountId: 'acct-1' } })?.id).toBe('cloudflare')

    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'acct-env')
    expect(configuredDecisionProviderFrom({ decision, apiKeys: { cloudflareApiToken: 'cf-token' } })?.id).toBe('cloudflare')
  })
})
