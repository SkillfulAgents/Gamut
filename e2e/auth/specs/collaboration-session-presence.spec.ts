import { test, expect, type BrowserContext } from '@playwright/test'

/** Three accounts on one server: the page's own (the owner), a member who writes, a viewer who never does. */
async function signUpTeam(page: import('@playwright/test').Page, browser: import('@playwright/test').Browser, baseURL: string | undefined, label: string) {
  const stamp = Date.now()
  const extra: BrowserContext[] = []
  const users: { id: string; name: string; context: BrowserContext }[] = []
  for (const [index, name] of ['Olive Owner', 'Mark Member', 'Vera Viewer'].entries()) {
    const context = index === 0 ? page.context() : await browser.newContext({ baseURL })
    if (index > 0) extra.push(context)
    const response = await context.request.post('/api/auth/sign-up/email', {
      data: { name, email: `${label}-${stamp}-${index}@example.test`, password: 'CollaborationTesting123!' },
    })
    expect(response.ok()).toBeTruthy()
    const { user } = await response.json()
    users.push({ id: user.id, name, context })
    expect((await context.request.put('/api/user-settings', { data: { setupCompleted: true } })).ok()).toBeTruthy()
  }
  return { users, close: () => Promise.all(extra.map(context => context.close())) }
}

test('a shared session\'s header shows who took part, and lists who has access', async ({ browser, page, baseURL }) => {
  test.setTimeout(90_000)
  const team = await signUpTeam(page, browser, baseURL, 'presence-took-part')
  try {
    const [, member, viewer] = team.users
    const created = await page.request.post('/api/agents', { data: { name: 'Session Presence' } })
    expect(created.ok()).toBeTruthy()
    const { slug } = await created.json()
    const endpoint = `/api/agents/${slug}`

    // An agent only its owner can open: the header is as it was.
    const solo = await page.request.post(`${endpoint}/sessions`, { data: { message: 'Just me here' } })
    expect(solo.ok()).toBeTruthy()
    const soloId = (await solo.json()).id as string
    await page.goto(`/agents/${slug}/sessions/${soloId}`)
    await expect(page.getByTestId('message-list')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('session-presence')).toHaveCount(0)

    expect((await page.request.post(`${endpoint}/access`, { data: { userId: member.id, role: 'user' } })).ok()).toBeTruthy()
    expect((await page.request.post(`${endpoint}/access`, { data: { userId: viewer.id, role: 'viewer' } })).ok()).toBeTruthy()

    // The member starts a session and the owner joins it.
    const joint = await member.context.request.post(`${endpoint}/sessions`, { data: { message: 'Mark starts this one' } })
    expect(joint.ok()).toBeTruthy()
    const jointId = (await joint.json()).id as string
    await expect.poll(async () => {
      const res = await page.request.post(`${endpoint}/sessions/${jointId}/messages`, { data: { content: 'Olive joins in' } })
      return res.status()
    }, { timeout: 30_000 }).toBeLessThan(300)

    const read = await (await page.request.get(`${endpoint}/sessions/${jointId}`)).json() as { participants?: { id: string }[]; agentParticipants?: unknown[] }
    expect(read.participants?.map(p => p.id)).toEqual([member.id, team.users[0].id])
    expect(read.agentParticipants).toEqual([])

    // Shared now, but in the solo session nobody else has written: still no row.
    await page.reload()
    await expect(page.getByTestId('message-list')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByTestId('session-presence')).toHaveCount(0)

    await page.goto(`/agents/${slug}/sessions/${jointId}`)
    const row = page.getByTestId('session-presence')
    await expect(row).toHaveAccessibleName('Took part: Mark Member. Show everyone', { timeout: 15_000 })
    await expect(row.getByRole('img', { includeHidden: true })).toHaveCount(1)

    await row.click()
    const list = page.getByTestId('session-presence-list')
    await expect(list.getByRole('region', { name: 'Took part' }).getByRole('listitem')).toHaveText([/Mark Member/, /Olive Owner \(you\)/])
    await expect(list.getByRole('region', { name: 'Has access' }).getByRole('listitem')).toHaveText([/Vera Viewer.*Has not written here.*viewer/])

    // A viewer sees the same row: reading who took part needs only read access.
    const viewerPage = await viewer.context.newPage()
    await viewerPage.goto(`/agents/${slug}/sessions/${jointId}`)
    await expect(viewerPage.getByTestId('session-presence')).toHaveAccessibleName('Took part: Mark Member, Olive Owner. Show everyone', { timeout: 15_000 })
  } finally {
    await team.close()
  }
})
