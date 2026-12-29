import type { AgentAvatarColor, AgentAvatarShape } from '@shared/lib/types/agent-avatar'
import type { LiveActivityAgentInput, LiveActivityStatus } from './live-activity-state'

/**
 * Development only: fixed agents for looking at the Live Activity without
 * making real agents busy. Shown with `open -g "superagent-dev://live-activity-fixture/<name>"`
 * (`off` returns to the real agents); the link is ignored in a packaged app.
 */

const ROSTER: Array<[string, string, AgentAvatarColor, AgentAvatarShape]> = [
  ['research', 'Research', 'tonal-blue', 'circle'],
  ['inbox', 'Inbox', 'tonal-green', 'squircle'],
  ['finance', 'Finance', 'tonal-orange', 'diamond'],
  ['seo', 'SEO', 'tonal-purple', 'triangle'],
  ['recruiting', 'Recruiting', 'tonal-teal', 'hexagon'],
  ['support', 'Support', 'tonal-pink', 'bloom'],
  ['ops', 'Ops', 'tonal-amber', 'arch'],
  ['sales', 'Sales', 'tonal-red', 'pill'],
]

const DETAILS: Record<LiveActivityStatus, string> = {
  working: 'Comparing Q3 vendor quotes',
  needsInput: 'Approve the wire transfer?',
  done: 'Weekly report is ready',
}

function agents(statuses: LiveActivityStatus[]): LiveActivityAgentInput[] {
  return statuses.map((status, i) => {
    const [slug, name, color, shape] = ROSTER[i % ROSTER.length]
    return { slug, name, avatar: { color, shape }, status, sessionId: null, sessionName: DETAILS[status], fresh: status === 'done' }
  })
}

const FIXTURES: Record<string, LiveActivityStatus[]> = {
  one: ['working'],
  'one-input': ['needsInput'],
  'one-done': ['done'],
  two: ['working', 'working'],
  'two-done': ['done', 'done'],
  many: ['working', 'working', 'done', 'working', 'done'],
  'many-input': ['working', 'needsInput', 'working', 'done', 'working'],
  overflow: ['working', 'working', 'needsInput', 'working', 'done', 'working', 'working', 'working', 'done'],
}

/** The named fixture's agents; an unknown name shows nothing. */
export function liveActivityFixture(name: string): LiveActivityAgentInput[] {
  return agents(FIXTURES[name] ?? [])
}
