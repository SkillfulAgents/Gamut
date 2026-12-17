import { describe, expect, it } from 'vitest'

import { MessageNotAcceptedError } from '@shared/lib/container/message-dispatch-error'

import { findAgentRuntimeError } from './agent-runtime-error'
import { LlmProviderNotFoundError } from './llm-provider-not-found/llm-provider-not-found-error'
import { AgentSpendLimitError } from './agent-spend-limit/agent-spend-limit-error'
import { StartError } from '../agent-actor/delivery-errors'
import { notAcceptedError } from '../agent-actor/delivery'
import { decodeActorError, encodeActorError } from '../agent-actor/actor-error-codec'

describe('findAgentRuntimeError', () => {
  it('finds the error when a send wraps it as the cause', () => {
    const runtimeError = new LlmProviderNotFoundError()
    const wrapped = new MessageNotAcceptedError('rejected', 'Failed to send message', { cause: runtimeError })

    expect(findAgentRuntimeError(wrapped)).toBe(runtimeError)
  })

  it('returns null for an ordinary error or a cause cycle', () => {
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    ;(a as { cause?: unknown }).cause = b

    expect(findAgentRuntimeError(new Error('Failed to send message'))).toBeNull()
    expect(findAgentRuntimeError(b)).toBeNull()
    expect(findAgentRuntimeError('not an error')).toBeNull()
  })
})

describe('toHttpResponse', () => {
  it('returns the status and a body with code and message', async () => {
    const res = new LlmProviderNotFoundError().toHttpResponse()

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({ code: 'llm_provider_not_found', error: 'LLM provider not found' })
  })
})

describe('a spend limit refusal', () => {
  it('reaches the chat routes as the limit card, for a new chat and a message, across the actor transport too', async () => {
    const sentence = 'Sales Ops reached its $20/day budget.'
    const refused = () => new MessageNotAcceptedError('rejected', sentence, { cause: new AgentSpendLimitError(sentence) })
    const newChat = new StartError('create-failed', false, sentence, { cause: refused() })
    const message = notAcceptedError(refused())

    for (const error of [newChat, message, decodeActorError(encodeActorError(newChat))]) {
      const res = findAgentRuntimeError(error)?.toHttpResponse()
      expect(res?.status).toBe(429)
      expect(await res?.json()).toEqual({ code: 'agent_spend_limit', error: sentence })
    }
  })
})
