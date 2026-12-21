import { beforeEach, describe, expect, it, vi } from 'vitest'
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
import { skillSuggestionForMessage, skillSuggestionForSessionMessage, claimSkillSuggestion } from './skill-suggestion'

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

  it('gives up on a decision that takes too long, so the message is not held back, and says so', async () => {
    let release = () => {}
    fake.hold = new Promise((resolve) => { release = resolve })
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await skillSuggestionForMessage('agent-a', 'Get the rows ready to file.', { deadlineMs: 20 })).toBeNull()
    // Logged, since nothing else tells a late answer from "no skill fits".
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('within 20 ms'))
    warned.mockRestore()
    release()
  })

  it('never fails the message: an error is reported and nothing is suggested', async () => {
    fake.listingError = new Error('workspace unreadable')
    expect(await skillSuggestionForMessage('agent-a', 'Get the rows ready to file.')).toBeNull()
    expect(fake.reported).toEqual([fake.listingError])
  })
})

describe('once per session', () => {
  it('lets a skill be suggested to a session only the first time', async () => {
    expect(await claimSkillSuggestion('agent-a', 'session-1', depot)).toBe(true)
    expect(await claimSkillSuggestion('agent-a', 'session-1', depot)).toBe(false)
    expect(await claimSkillSuggestion('agent-a', 'session-2', depot)).toBe(true)
    expect(await claimSkillSuggestion('agent-b', 'session-1', depot)).toBe(true)
  })

  it('suggests a skill on a session\'s message once, and not again later in the session', async () => {
    expect(await skillSuggestionForSessionMessage('agent-a', 'session-9', 'Get the rows ready to file.')).toEqual(depot)
    expect(await skillSuggestionForSessionMessage('agent-a', 'session-9', 'File this morning\'s rows too.')).toBeNull()
    expect(fake.asked).toHaveLength(2)
  })
})
