import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeliverRequest, DeliverResult } from '@shared/lib/agent-actor/types'
import type { DiscoverableSkill } from '@shared/lib/types/skillset'

const fake = vi.hoisted(() => ({
  skillsets: [{ id: 'community' }] as { id: string }[],
  skills: [] as unknown[],
  suggested: null as unknown,
  /** Resolves the decision when a test wants it to hang first. */
  hold: null as Promise<void> | null,
  asked: [] as string[],
  listingError: null as Error | null,
  /** How many times the agent's installable skills were read from the files. */
  listings: 0,
  decisionModel: true,
  reported: [] as unknown[],
  /** The agents whose actor was asked for, to send a note again. */
  required: [] as string[],
  deliver: vi.fn(async (_request: DeliverRequest): Promise<DeliverResult> => ({ status: 'sent', queued: true })),
}))
vi.mock('@shared/lib/agent-actor', () => ({
  agents: { require: async (slug: string) => { fake.required.push(slug); return { messages: { deliver: fake.deliver } } } },
}))
vi.mock('@shared/lib/config/settings', () => ({ getSettings: async () => ({ skillsets: fake.skillsets }) }))
vi.mock('@shared/lib/services/skillset-service', () => ({
  getDiscoverableSkills: async () => {
    fake.listings += 1
    if (fake.listingError) throw fake.listingError
    return fake.skills
  },
}))
vi.mock('@shared/lib/decision', () => ({ configuredDecisionProviderFrom: () => (fake.decisionModel ? {} : null) }))
vi.mock('./suggest-skill', () => ({
  SUGGEST_SKILL_MAX_SKILLS: 100,
  suggestSkill: async (message: string) => {
    fake.asked.push(message)
    if (fake.hold) await fake.hold
    return fake.suggested
  },
}))
vi.mock('@shared/lib/error-reporting', () => ({ captureException: (error: unknown) => { fake.reported.push(error) } }))

import { forgetInstallableSkills } from '@shared/lib/services/installable-skills-cache'
import { followUpWithSkillSuggestion, resendDiscardedSkillSuggestion, skillSuggestionForMessage } from './skill-suggestion'

const depot: DiscoverableSkill = {
  skillsetId: 'community', skillsetName: 'Gamut Community', name: 'depot-intake',
  description: 'Prepare incoming supplier rows the way the depot files them.', version: '1.0.0', path: 'skills/depot-intake/SKILL.md',
}

beforeEach(async () => {
  await forgetInstallableSkills('agent-a')
  fake.listings = 0
  fake.decisionModel = true
  fake.skillsets = [{ id: 'community' }]
  fake.skills = [depot]
  fake.suggested = depot
  fake.hold = null
  fake.asked = []
  fake.listingError = null
  fake.reported = []
  fake.required = []
})

describe('skillSuggestionForMessage', () => {
  it('asks about what the person wrote, without the blocks the app added to it', async () => {
    const sent = '\\[Dana]: Get the rows ready to file.\n\n[Attached files:]\n- /workspace/uploads/incoming.csv'
    expect(await skillSuggestionForMessage('agent-a', sent)).toEqual(depot)
    expect(fake.asked).toEqual(['Get the rows ready to file.'])
  })

  it('asks nothing about a slash command, a system notice or an empty message', async () => {
    expect(await skillSuggestionForMessage('agent-a', '/compact')).toBeNull()
    expect(await skillSuggestionForMessage('agent-a', '[SYSTEM] A scheduled wake-up fired.')).toBeNull()
    expect(await skillSuggestionForMessage('agent-a', '[Attached files:]\n- /workspace/uploads/a.csv')).toBeNull()
    expect(fake.asked).toEqual([])
  })

  it('asks nothing when no skillset is configured or the agent has every skill', async () => {
    fake.skillsets = []
    expect(await skillSuggestionForMessage('agent-a', 'Get the rows ready to file.')).toBeNull()
    fake.skillsets = [{ id: 'community' }]
    fake.skills = []
    expect(await skillSuggestionForMessage('agent-a', 'Get the rows ready to file.')).toBeNull()
    expect(fake.asked).toEqual([])
  })

  it('reads no file when there is no decision model or no skillset to ask about', async () => {
    fake.decisionModel = false
    expect(await skillSuggestionForMessage('agent-a', 'Get the rows ready to file.')).toBeNull()
    fake.decisionModel = true
    fake.skillsets = []
    expect(await skillSuggestionForMessage('agent-a', 'Get the rows ready to file.')).toBeNull()
    expect(fake.listings).toBe(0)
  })

  it('lists an agent\'s installable skills once, and again after it installs one', async () => {
    expect(await skillSuggestionForMessage('agent-a', 'Get the rows ready to file.')).toEqual(depot)
    expect(await skillSuggestionForMessage('agent-a', 'File this morning\'s rows too.')).toEqual(depot)
    expect(fake.listings).toBe(1)

    // What an install through the host does: the skill is no longer one to suggest.
    await forgetInstallableSkills('agent-a')
    fake.skills = []
    expect(await skillSuggestionForMessage('agent-a', 'And the afternoon rows.')).toBeNull()
    expect(await skillSuggestionForMessage('agent-a', 'And the evening rows.')).toBeNull()
    expect(fake.listings).toBe(2)
  })

  it('never fails the message: an error is reported and nothing is suggested', async () => {
    fake.listingError = new Error('workspace unreadable')
    expect(await skillSuggestionForMessage('agent-a', 'Get the rows ready to file.')).toBeNull()
    expect(fake.reported).toEqual([fake.listingError])
  })
})

describe('followUpWithSkillSuggestion', () => {
  beforeEach(() => fake.deliver.mockClear())

  it('sends the session a note that joins the running turn, with the one for a finished job to send if none runs', async () => {
    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-a', 'session-20', Promise.resolve(depot))
    expect(fake.deliver).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'session-20',
      content: expect.stringMatching(/^\[SYSTEM\] Skill suggestion for the person's last request: [^\n]*"depot-intake"[^\n]*skill_path "skills\/depot-intake\/SKILL\.md"/),
      uuid: expect.any(String),
      whenIdle: { content: expect.stringMatching(/^\[SYSTEM\] Skill suggestion: [^\n]*job you just finished, the skill "depot-intake"/) },
      keepOpenRequests: true,
      context: { sender: { type: 'automated', id: 'skill-suggestion' } },
    })
  })

  it('sends nothing when no skill fits, and a skill only once per session', async () => {
    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-a', 'session-21', Promise.resolve(null))
    expect(fake.deliver).not.toHaveBeenCalled()
    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-a', 'session-21', Promise.resolve(depot))
    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-a', 'session-21', Promise.resolve(depot))
    expect(fake.deliver).toHaveBeenCalledTimes(1)
    // Another session, or another agent's session of the same id, is told for itself.
    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-a', 'session-23', Promise.resolve(depot))
    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-b', 'session-21', Promise.resolve(depot))
    expect(fake.deliver).toHaveBeenCalledTimes(3)
  })

  it('reports a note that could not be delivered and does not send it again', async () => {
    const refused = new Error('container unavailable')
    fake.deliver.mockRejectedValueOnce(refused)
    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-a', 'session-22', Promise.resolve(depot))
    expect(fake.reported).toEqual([refused])
    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-a', 'session-22', Promise.resolve(depot))
    expect(fake.deliver).toHaveBeenCalledTimes(1)
  })
})

describe('resendDiscardedSkillSuggestion', () => {
  beforeEach(() => fake.deliver.mockClear())
  const sentUuid = () => fake.deliver.mock.calls.at(-1)![0].uuid as string

  it('sends a note again when the turn it waited in was interrupted, into the turn that replaced it and never to start one', async () => {
    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-a', 'session-30', Promise.resolve(depot))
    const first = sentUuid()

    await resendDiscardedSkillSuggestion({ agentSlug: 'agent-a', sessionId: 'session-30', messageUuid: first })
    expect(fake.required).toEqual(['agent-a'])
    expect(fake.deliver).toHaveBeenCalledTimes(2)
    expect(fake.deliver).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 'session-30',
      content: expect.stringContaining('"depot-intake"'),
      whenIdle: 'skip',
      keepOpenRequests: true,
    }))
    // It went under a new id, and the old one is done with.
    expect(sentUuid()).not.toBe(first)
    await resendDiscardedSkillSuggestion({ agentSlug: 'agent-a', sessionId: 'session-30', messageUuid: first })
    expect(fake.deliver).toHaveBeenCalledTimes(2)
    // The note that went again can be interrupted too.
    await resendDiscardedSkillSuggestion({ agentSlug: 'agent-a', sessionId: 'session-30', messageUuid: sentUuid() })
    expect(fake.deliver).toHaveBeenCalledTimes(3)
  })

  it('does nothing for a discarded message that was not a skill note', async () => {
    await resendDiscardedSkillSuggestion({ agentSlug: 'agent-a', sessionId: 'session-31', messageUuid: 'someone-typed-this' })
    expect(fake.deliver).not.toHaveBeenCalled()
  })

  it('does not remember a note that started a turn of its own: nothing can discard it', async () => {
    fake.deliver.mockResolvedValueOnce({ status: 'sent', queued: false })
    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-a', 'session-32', Promise.resolve(depot))
    await resendDiscardedSkillSuggestion({ agentSlug: 'agent-a', sessionId: 'session-32', messageUuid: sentUuid() })
    expect(fake.deliver).toHaveBeenCalledTimes(1)
  })

  it('lets the skill be suggested again when no turn was running to take the note (the person pressed Stop)', async () => {
    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-a', 'session-33', Promise.resolve(depot))
    fake.deliver.mockResolvedValueOnce({ status: 'skipped' })
    await resendDiscardedSkillSuggestion({ agentSlug: 'agent-a', sessionId: 'session-33', messageUuid: sentUuid() })
    expect(fake.deliver).toHaveBeenCalledTimes(2)

    await followUpWithSkillSuggestion({ deliver: fake.deliver }, 'agent-a', 'session-33', Promise.resolve(depot))
    expect(fake.deliver).toHaveBeenCalledTimes(3)
  })
})
