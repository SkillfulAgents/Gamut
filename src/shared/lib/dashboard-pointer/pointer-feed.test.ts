import { describe, expect, it } from 'vitest'
import { admitDashboardPointerReport, dashboardPointerChannel, publishDashboardPointer, subscribeToDashboardPointer } from './pointer-feed'
import { DASHBOARD_POINTER_RATE_LIMIT, type DashboardPointerEvent } from './pointer-schema'

const sales = { agentSlug: 'agent-a', dashboardSlug: 'sales' }
const event: DashboardPointerEvent = {
  kind: 'position',
  sender: { id: 'user-1', name: 'Sam', avatarColor: 'tonal-blue' },
  tabId: 'tab-00000001',
  anchor: { selector: '#total', fx: 0.5, fy: 0.25, route: '/' },
}

describe('dashboard pointer feed', () => {
  it('delivers an event to followers of that dashboard only', async () => {
    const here: DashboardPointerEvent[] = []
    const otherDashboard: DashboardPointerEvent[] = []
    const otherAgent: DashboardPointerEvent[] = []
    await subscribeToDashboardPointer(sales, (e) => here.push(e))
    await subscribeToDashboardPointer({ ...sales, dashboardSlug: 'costs' }, (e) => otherDashboard.push(e))
    await subscribeToDashboardPointer({ ...sales, agentSlug: 'agent-b' }, (e) => otherAgent.push(e))

    await publishDashboardPointer(sales, event)

    expect(here).toEqual([event])
    expect(otherDashboard).toEqual([])
    expect(otherAgent).toEqual([])
  })

  it('stops delivering once the signal aborts', async () => {
    const seen: DashboardPointerEvent[] = []
    const following = new AbortController()
    await subscribeToDashboardPointer(sales, (e) => seen.push(e), { signal: following.signal })
    following.abort()
    await publishDashboardPointer(sales, event)
    expect(seen).toEqual([])
  })

  it('refuses an event the schema does not allow, so a follower never sees one', async () => {
    const bad = { ...event, anchor: { ...event.anchor!, fx: 2 } }
    await expect(publishDashboardPointer(sales, bad)).rejects.toThrow()
  })

  it('keeps nothing: a follower that arrives later is not sent an earlier position', async () => {
    await publishDashboardPointer(sales, event)
    const late: DashboardPointerEvent[] = []
    await subscribeToDashboardPointer(sales, (e) => late.push(e))
    expect(late).toEqual([])
    expect(dashboardPointerChannel(sales).topic.name).toBe('events:dashboard:pointer')
  })

  it('admits the limit per person and dashboard, then refuses, without counting other people or dashboards', async () => {
    for (let i = 0; i < DASHBOARD_POINTER_RATE_LIMIT; i++) {
      expect((await admitDashboardPointerReport(sales.agentSlug, 'user-1')).admitted).toBe(true)
    }
    const refused = await admitDashboardPointerReport(sales.agentSlug, 'user-1')
    expect(refused.admitted).toBe(false)
    expect(refused.remaining).toBe(0)
    expect((await admitDashboardPointerReport(sales.agentSlug, 'user-2')).admitted).toBe(true)
    expect((await admitDashboardPointerReport('another-agent', 'user-1')).admitted).toBe(true)
  })
})
