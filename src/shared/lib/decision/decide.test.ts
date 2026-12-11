import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const settings = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))
vi.mock('../config/settings', () => ({ getSettings: async () => settings.current }))
const platformToken = vi.hoisted(() => ({ current: 'platform-token' as string | null }))
vi.mock('@shared/lib/services/platform-auth-service', () => ({ platformAccessTokenFrom: () => platformToken.current }))
vi.mock('@shared/lib/platform-auth/config', () => ({ getPlatformProxyBaseUrl: () => 'https://proxy.example.test' }))
const summarizer = vi.hoisted(() => ({
  configuredLlmClientFrom: vi.fn(async () => ({ client: {}, model: 'summarizer-model' })),
  createSummarizerText: vi.fn<(...args: unknown[]) => Promise<string | null>>(),
}))
vi.mock('../llm-provider/helpers', () => summarizer)

import { decide } from './decide'
import type { DecisionRequest } from './types'

const request: DecisionRequest = {
  state: 'Weekly newsletter from a vendor: "Five tips for spring cleaning your inbox."',
  questions: {
    should_run: { type: 'yesno', instructions: 'The task says to ignore newsletters. Should the agent handle this email?' },
    folder: { type: 'choice', instructions: 'Where should this email go?', options: { inbox: 'Needs a reply.', archive: 'No action needed.' } },
    priority: { type: 'score', instructions: 'How urgent is it?', levels: ['Low', 'Medium', 'High'] },
  },
}
const shouldRunOnly: DecisionRequest = { ...request, questions: { should_run: request.questions.should_run } }

function respond(status: number, body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })))
}

beforeEach(() => {
  settings.current = {}
  platformToken.current = 'platform-token'
  summarizer.createSummarizerText.mockReset()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('decide', () => {
  it('returns the decision model answers', async () => {
    respond(200, { answers: [{ type: 'predicate', name: 'should_run', probability: 0.05 }] })

    expect(await decide(shouldRunOnly)).toEqual({ source: 'decision-model', answers: { should_run: { type: 'yesno', probability: 0.05 } } })
    expect(summarizer.createSummarizerText).not.toHaveBeenCalled()
  })

  it('keeps a refusal and does not ask the summarizer', async () => {
    respond(200, { answers: [{ type: 'refusal', name: 'should_run' }] })

    expect(await decide(shouldRunOnly)).toEqual({ source: 'decision-model', answers: { should_run: { type: 'refused' } } })
    expect(summarizer.createSummarizerText).not.toHaveBeenCalled()
  })

  it('falls back to the summarizer when the decision model call fails', async () => {
    respond(400, { error: { message: 'Unknown model' } })
    summarizer.createSummarizerText.mockResolvedValue(JSON.stringify({ should_run: { probability: 0.1 } }))

    expect(await decide(shouldRunOnly)).toEqual({ source: 'summarizer', answers: { should_run: { type: 'yesno', probability: 0.1 } } })
  })

  it('falls back to the summarizer when no decision model is configured', async () => {
    platformToken.current = null
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    summarizer.createSummarizerText.mockResolvedValue(JSON.stringify({ should_run: { probability: 0.1 } }))

    expect((await decide(shouldRunOnly)).source).toBe('summarizer')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('summarizer fallback', () => {
  beforeEach(() => {
    platformToken.current = null
  })

  it('asks for a JSON schema with every question and option', async () => {
    summarizer.createSummarizerText.mockResolvedValue(JSON.stringify({
      should_run: { probability: 0.1 },
      folder: { probabilities: { inbox: 0.2, archive: 0.8 } },
      priority: { probabilities: { 0: 0.7, 1: 0.2, 2: 0.1 } },
    }))

    await decide(request)

    const [, params] = summarizer.createSummarizerText.mock.calls[0] as [unknown, { model: string; output_config: { format: { schema: unknown } } }]
    expect(params.model).toBe('summarizer-model')
    expect(params.output_config.format.schema).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['should_run', 'folder', 'priority'],
      properties: {
        should_run: { type: 'object', additionalProperties: false, required: ['probability'], properties: { probability: { type: 'number' } } },
        folder: {
          type: 'object',
          additionalProperties: false,
          required: ['probabilities'],
          properties: {
            probabilities: {
              type: 'object',
              additionalProperties: false,
              required: ['inbox', 'archive'],
              properties: { inbox: { type: 'number' }, archive: { type: 'number' } },
            },
          },
        },
        priority: {
          type: 'object',
          additionalProperties: false,
          required: ['probabilities'],
          properties: {
            probabilities: {
              type: 'object',
              additionalProperties: false,
              required: ['0', '1', '2'],
              properties: { 0: { type: 'number' }, 1: { type: 'number' }, 2: { type: 'number' } },
            },
          },
        },
      },
    })
  })

  it('normalizes the probabilities and picks the most likely choice and the expected score', async () => {
    summarizer.createSummarizerText.mockResolvedValue(JSON.stringify({
      should_run: { probability: 0.1 },
      folder: { probabilities: { inbox: 0.125, archive: 0.375 } },
      priority: { probabilities: { 0: 0.5, 1: 0.25, 2: 0.25 } },
    }))

    const result = await decide(request)

    expect(result.answers.folder).toEqual({ type: 'choice', choice: 'archive', confidence: 0.75, probabilities: { inbox: 0.25, archive: 0.75 } })
    expect(result.answers.priority).toEqual({ type: 'score', score: 0.75, confidence: 0.5, probabilities: [0.5, 0.25, 0.25] })
  })

  it('throws when the summarizer leaves a question out', async () => {
    summarizer.createSummarizerText.mockResolvedValue(JSON.stringify({ should_run: { probability: 0.1 } }))

    await expect(decide(request)).rejects.toThrow()
  })

  it('throws when the summarizer returns text that is not JSON', async () => {
    summarizer.createSummarizerText.mockResolvedValue('Probably not.')

    await expect(decide(shouldRunOnly)).rejects.toThrow('The summarizer returned malformed JSON')
  })
})
