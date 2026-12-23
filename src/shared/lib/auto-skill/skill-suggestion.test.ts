import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeliverRequest } from '@shared/lib/agent-actor/types'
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
import { followUpWithSkillSuggestion, skillSuggestionForMessage } from './skill-suggestion'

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
  const deliver = vi.fn(async (_request: DeliverRequest) => ({ status: 'sent' as const, queued: true }))
  beforeEach(() => deliver.mockClear())

  it('tells the session of the skill in a hidden note that joins the running turn and starts none of its own', async () => {
    await followUpWithSkillSuggestion({ deliver }, 'agent-a', 'session-20', Promise.resolve(depot))
    expect(deliver).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'session-20',
      content: expect.stringMatching(/^\[SYSTEM\] Skill suggestion for the person's last request: [^\n]*"depot-intake"[^\n]*skill_path "skills\/depot-intake\/SKILL\.md"/),
      uuid: expect.any(String),
      appendWhenIdle: true,
      keepOpenRequests: true,
      context: { sender: { type: 'automated', id: 'skill-suggestion' } },
    })
  })

  it('sends nothing when no skill fits, and a skill only once per session', async () => {
    await followUpWithSkillSuggestion({ deliver }, 'agent-a', 'session-21', Promise.resolve(null))
    expect(deliver).not.toHaveBeenCalled()
    await followUpWithSkillSuggestion({ deliver }, 'agent-a', 'session-21', Promise.resolve(depot))
    await followUpWithSkillSuggestion({ deliver }, 'agent-a', 'session-21', Promise.resolve(depot))
    expect(deliver).toHaveBeenCalledTimes(1)
    // Another session, or another agent's session of the same id, is told for itself.
    await followUpWithSkillSuggestion({ deliver }, 'agent-a', 'session-23', Promise.resolve(depot))
    await followUpWithSkillSuggestion({ deliver }, 'agent-b', 'session-21', Promise.resolve(depot))
    expect(deliver).toHaveBeenCalledTimes(3)
  })

  it('reports a note that could not be delivered and does not send it again', async () => {
    const refused = new Error('container unavailable')
    deliver.mockRejectedValueOnce(refused)
    await followUpWithSkillSuggestion({ deliver }, 'agent-a', 'session-22', Promise.resolve(depot))
    expect(fake.reported).toEqual([refused])
    await followUpWithSkillSuggestion({ deliver }, 'agent-a', 'session-22', Promise.resolve(depot))
    expect(deliver).toHaveBeenCalledTimes(1)
  })
})
