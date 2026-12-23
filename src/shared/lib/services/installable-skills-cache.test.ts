import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiscoverableSkill } from '@shared/lib/types/skillset'
import { cachedInstallableSkills, forgetInstallableSkills, rememberInstallableSkills } from './installable-skills-cache'

const depot: DiscoverableSkill = {
  skillsetId: 'community', skillsetName: 'Gamut Community', name: 'depot-intake',
  description: 'Prepare incoming supplier rows the way the depot files them.', version: '1.0.0', path: 'skills/depot-intake/SKILL.md',
}
const MINUTE_MS = 60_000

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-21T12:00:00Z') }) })
afterEach(() => { vi.useRealTimers() })
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms)

describe('installable skills cache', () => {
  it('keeps an agent\'s list for ten minutes, apart from other agents', async () => {
    await rememberInstallableSkills('agent-kept', [depot])
    expect(await cachedInstallableSkills('agent-kept')).toEqual([depot])
    expect(await cachedInstallableSkills('agent-other')).toBeUndefined()
    advance(9 * MINUTE_MS)
    expect(await cachedInstallableSkills('agent-kept')).toEqual([depot])
    advance(MINUTE_MS)
    expect(await cachedInstallableSkills('agent-kept')).toBeUndefined()
  })

  it('keeps an empty list for a minute only: a skillset still downloading is listed again soon', async () => {
    await rememberInstallableSkills('agent-empty', [])
    expect(await cachedInstallableSkills('agent-empty')).toEqual([])
    advance(MINUTE_MS)
    expect(await cachedInstallableSkills('agent-empty')).toBeUndefined()
  })

  it('forgets an agent\'s list', async () => {
    await rememberInstallableSkills('agent-forgotten', [depot])
    await forgetInstallableSkills('agent-forgotten')
    expect(await cachedInstallableSkills('agent-forgotten')).toBeUndefined()
  })
})
