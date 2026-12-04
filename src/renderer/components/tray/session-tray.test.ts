import { describe, expect, it } from 'vitest'
import { defineTrayResident } from './tray-resident'
import { SessionTray } from './session-tray'
import type { FileTab } from '@renderer/context/file-preview-context'

function file(name: string): FileTab {
  return { kind: 'file', agentSlug: 'a', filePath: '/workspace/' + name, displayName: name, pdfPage: 1, version: 1 }
}
const page = { targetId: 'p', title: 'First page', active: true, index: 0, url: 'about:blank' }

declare module './tray-resident' {
  interface TrayUtilityTargets {
    collectionFixture: string | null
    resourceFixture: string | null
    'resourceFixture:child': string | null
  }
}

describe('session tray navigation', () => {
  it('selects the next mixed tab when a file is closed, retaining subsequent files', () => {
    const tray = new SessionTray()
    tray.openFileTab(file('first.md'))
    const first = tray.snapshot().selected!
    tray.browserAvailable(true)
    tray.syncBrowser([page], 'p')
    tray.openFileTab(file('second.md'))
    tray.select(first)
    tray.close(first)
    expect(tray.snapshot().tabs.map(tab => tab.kind)).toEqual(['browser', 'file'])
    expect(tray.snapshot().selected).toBe('browser:p')
  })

  it('keeps a file selected through browser follow, reconnect and repeated opens', () => {
    const tray = new SessionTray()
    tray.browserAvailable(true)
    tray.openFileTab(file('notes.pdf'))
    const { selected } = tray.snapshot()
    tray.hide()
    tray.syncBrowser([page, { ...page, targetId: 'q', index: 1 }], 'q')
    expect(tray.snapshot()).toMatchObject({ selected, hidden: true })
    tray.openFileTab(file('notes.pdf'))
    expect(tray.snapshot()).toMatchObject({ selected, hidden: false })
    expect(tray.snapshot().tabs).toHaveLength(3)
  })

  it('follows a target announced before its tab, without taking focus from another resident', () => {
    const tray = new SessionTray()
    const second = { ...page, targetId: 'q', index: 1 }
    const third = { ...page, targetId: 'r', index: 2 }
    tray.browserAvailable(true)
    tray.syncBrowser([page], 'p')
    tray.syncBrowser([page], 'q')
    expect(tray.snapshot().selected).toBe('browser:p')
    tray.syncBrowser([page, second], 'q')
    expect(tray.snapshot().selected).toBe('browser:q')
    tray.syncBrowser([page, second], 'r')
    tray.openFileTab(file('notes.md'))
    const fileKey = tray.snapshot().selected
    tray.syncBrowser([page, second, third], 'r')
    expect(tray.snapshot().selected).toBe(fileKey)
  })

  it('replaces a launcher in place and remembers the selection through renames', () => {
    const tray = new SessionTray()
    tray.openNew()
    const newKey = tray.snapshot().selected!
    tray.openNew()
    tray.select(newKey)
    tray.pickFromLauncher(newKey, () => tray.openFileTab(file('a.md')))
    tray.mapFiles(() => file('b.md'))
    const { tabs, selected } = tray.snapshot()
    expect(tabs.map(tab => tab.kind)).toEqual(['file', 'new'])
    expect(selected).toBe(tabs[0].key)
  })

  it('preserves a launcher when opening from chat and keeps the mixed order through status hydration', () => {
    const tray = new SessionTray()
    tray.browserAvailable(true)
    tray.syncBrowser([page], 'p')
    tray.openFileTab(file('notes.md'))
    const notes = tray.snapshot().selected!
    tray.openNew()
    const launcher = tray.snapshot().selected!
    tray.openFileTab(file('notes.md'))
    tray.browserAvailable(null)
    tray.browserAvailable(true)
    tray.syncBrowser([page], 'p')
    tray.close(notes)
    expect(tray.snapshot().selected).toBe(launcher)
    expect(tray.snapshot().tabs.map(tab => tab.kind)).toEqual(['browser', 'new'])
  })

  it('keeps a resident namespace distinct from a resource with the same name', () => {
    const components = { Icon: () => null, Panel: () => null }
    const resources = defineTrayResident({ id: 'resourceFixture', label: 'Resources', keyFor: item => item ?? 'list', ...components })
    const child = defineTrayResident({ id: 'resourceFixture:child', label: 'Child', ...components })
    const tray = new SessionTray([resources, child])
    tray.openUtility('resourceFixture', 'child')
    tray.openUtility('resourceFixture:child')
    expect(tray.snapshot().tabs).toHaveLength(2)
  })

  it('lets a resident group its details or give each resource a peer tab', () => {
    const components = { Icon: () => null, Panel: () => null }
    const grouped = defineTrayResident({ id: 'collectionFixture', label: 'All', ...components })
    const multiple = defineTrayResident({ id: 'resourceFixture', label: 'Resources',
      keyFor: item => item ?? 'list', titleFor: item => item ?? 'All resources', ...components })
    const tray = new SessionTray([grouped, multiple])
    tray.openUtility('collectionFixture', 'a')
    tray.openUtility('collectionFixture', 'b')
    tray.openUtility('resourceFixture', 'p')
    tray.openUtility('resourceFixture', 'q')
    tray.openUtility('resourceFixture', 'p')
    const { tabs, selected } = tray.snapshot()
    expect(tabs).toHaveLength(3)
    expect(tabs[0]).toMatchObject({ target: 'b' })
    expect(tabs[1]).toMatchObject({ key: selected, target: 'p' })
    expect(multiple.titleFor?.('q')).toBe('q')
  })
})

describe('a browser that went away by itself', () => {
  const second = { ...page, targetId: 'q', index: 1, active: false }

  it('stands for its pages with one Browser tab, where they were, and keeps it selected', () => {
    const tray = new SessionTray()
    tray.openFileTab(file('notes.md'))
    tray.browserAvailable(true)
    tray.syncBrowser([page, second], 'q')
    tray.openFileTab(file('after.md'))
    tray.select('browser:q')

    tray.browserLost()

    expect(tray.snapshot().tabs.map(tab => tab.key)).toEqual([tray.snapshot().tabs[0].key, 'browser:pending', tray.snapshot().tabs[2].key])
    expect(tray.snapshot().tabs.map(tab => tab.kind)).toEqual(['file', 'browser', 'file'])
    expect(tray.snapshot().selected).toBe('browser:pending')
  })

  it('leaves another tab selected, and lists the restored pages in the Browser tab\'s place', () => {
    const tray = new SessionTray()
    tray.browserAvailable(true)
    tray.syncBrowser([page], 'p')
    tray.openFileTab(file('notes.md'))
    const notes = tray.snapshot().selected

    tray.browserLost()
    expect(tray.snapshot().selected).toBe(notes)

    tray.syncBrowser([page, second], 'p')
    expect(tray.snapshot().tabs.map(tab => tab.key)).toEqual(['browser:p', 'browser:q', notes])
  })

  it('changes nothing when the browser has no pages listed', () => {
    const tray = new SessionTray()
    tray.openFileTab(file('notes.md'))
    const before = tray.snapshot()
    tray.browserLost()
    expect(tray.snapshot()).toEqual(before)
  })
})
