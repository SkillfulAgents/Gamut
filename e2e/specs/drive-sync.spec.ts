import { test, expect, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'

function uploadMetadata(header: string) {
  try { return JSON.parse(header) }
  catch { throw new Error('Malformed sync header') }
}

async function setup(page: Page, { canUpload = true } = {}) {
  // Chromium supplies real, persistent directory handles and writable streams.
  // Only the OS picker and remote Google account are replaced.
  await page.addInitScript(() => {
    Object.assign(window, {
      showDirectoryPicker: async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop', { create: true }),
    })
  })
  const name = 'Brief.txt'
  const volume = {
    id: 'demo', type: 'googledrive', name: 'Launch', visibility: 'private', canManage: true, sourceLabel: 'Google Drive · Launch',
    owners: [{ userId: 'demo', name: 'Alex', role: 'owner' }], globalAccess: null, health: 'ok', attachmentCount: 0, hostPath: null,
  }
  await page.route('**/api/volume-definitions', route => route.fulfill({ json: [volume] }))
  await page.route('**/api/volume-definitions/demo/agents', route => route.fulfill({ json: { attachments: [] } }))
  await page.route('**/api/volume-definitions/demo/folders*', route => route.fulfill({ json: { root: '', path: '', entries: [], truncated: false } }))
  let sourceChecks = 0
  const drive = { remote: '', exists: false, version: 1, uploads: 0, holdReply: false }
  const file = () => ({ size: Buffer.byteLength(drive.remote), id: 'original', hash: createHash('sha256').update(drive.remote).digest('hex'), version: String(drive.version) })
  await page.route('**/api/volume-definitions/demo/sync', route => {
    if (route.request().method() === 'GET') sourceChecks++
    if (route.request().method() === 'GET') return route.fulfill({ json: { key: 'pair', pairKey: 'pair', canUpload, folder: 'Launch', account: 'Demo' } })
    const meta = route.request().headers()['x-gamut-sync']
    const body = meta ? uploadMetadata(meta) : route.request().postDataJSON()
    if (body.action === 'scan') return route.fulfill({ json: drive.exists ? [{ name, file: file() }] : [] })
    if (body.expected?.id !== 'original' || body.expected?.version !== String(drive.version)) return route.fulfill({ status: 409, json: { error: 'Google Drive changed' } })
    if (body.action === 'download') return route.fulfill({ body: Buffer.from(drive.remote), contentType: 'application/octet-stream' })
    drive.uploads++
    drive.remote = route.request().postDataBuffer()?.toString() ?? ''
    drive.version++
    if (drive.holdReply) return // Simulate losing this tab after Google committed the upload.
    return route.fulfill({ json: file() })
  })
  const local = (text?: string) => page.evaluate(async ({ name, text }) => {
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop')
    const handle = await folder.getFileHandle(name, { create: text !== undefined })
    if (text !== undefined) {
      const writer = await handle.createWritable()
      await writer.write(text)
      await writer.close()
    }
    return (await handle.getFile()).text()
  }, { name, text })

  await page.goto('/settings/volumes?volume=demo')
  const panel = page.getByRole('region', { name: 'Folder sync' })
  const click = (name: string) => panel.getByRole('button', { name, exact: true }).click()
  const dialog = page.getByRole('alertdialog')
  const confirm = () => dialog.getByRole('button', { name: /^(Pull|Push) \d+ files?$/ }).click()
  await expect(panel).toBeVisible()
  expect(sourceChecks).toBe(0)
  await click('Sync with this computer')
  await expect(panel.getByRole('button', { name: 'Pull' })).toBeVisible()
  return { panel, drive, click, local, name, dialog, confirm }
}

async function backups(page: Page) {
  return page.evaluate(async () => {
    const output = await (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop').then(dir => dir.getDirectoryHandle('Gamut recovery'))
    const files: Record<string, string> = {}
    async function walk(folder: FileSystemDirectoryHandle, prefix: string) {
      for await (const entry of folder.values()) {
        if (entry.kind === 'directory') await walk(entry, prefix + entry.name + '/')
        else files[prefix + entry.name] = await (await entry.getFile()).text()
      }
    }
    await walk(output, '')
    return files
  })
}

// Advance the browser clock beyond the quiet period without waiting in CI.
async function settle(page: Page) {
  await page.clock.setFixedTime(new Date(Date.now() + 60_000))
}

test('one folder and one confirmation pull in place, then Push updates the original ID after restart', async ({ page }) => {
  const { panel, click, drive, local, dialog, confirm } = await setup(page)
  drive.exists = true
  drive.remote = 'Original'
  await click('Pull')
  const warning = dialog.getByRole('note')
  await expect(warning).toBeVisible()
  await expect(warning).toContainText('Save and close your files')
  await expect(warning).toContainText('even with backups')
  await expect(dialog).toHaveAccessibleDescription(/Risk of data loss.*even with backups/)
  await expect(dialog).toContainText('1 new file')
  await expect(dialog.getByRole('checkbox')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(local()).rejects.toThrow()
  await click('Pull')
  await confirm()
  await expect(panel).toContainText('Pulled 1 file')
  expect(await local()).toBe('Original')
  await page.reload()
  await local('My edit')
  await click('Push')
  await expect(panel).toContainText('Pushed 1 file')
  expect(drive.remote).toBe('My edit')
  expect(drive.uploads).toBe(1)
  await settle(page)
  drive.remote = 'Agent edit'
  drive.version++
  await click('Pull')
  await expect(dialog).toContainText('1 update')
  await confirm()
  await expect(panel).toContainText('Pulled 1 file')
  expect(await local()).toBe('Agent edit')
  expect(Object.values(await backups(page)).sort()).toEqual(['My edit', 'Original'])
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
})

test('skips a recent target, rechecks after confirmation and preserves both conflicting versions', async ({ page }) => {
  const { panel, click, drive, local, dialog, confirm } = await setup(page)
  drive.exists = true
  drive.remote = 'Initial'
  await local(drive.remote)
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
  drive.remote = 'Remote change'
  drive.version++
  await local('Initial')
  await click('Pull')
  await expect(panel).toContainText('recently saved')
  await expect(dialog).toBeHidden()
  await settle(page)
  await click('Pull')
  await expect(dialog).toBeVisible()
  await local('Local change')
  await confirm()
  await expect(panel.getByRole('alert')).toContainText('Local folder changed')
  for (const action of ['Push', 'Pull']) {
    await click(action)
    await expect(panel).toContainText('1 conflict')
    await expect(dialog).toBeHidden()
  }
  expect(await local()).toBe('Local change')
  expect(drive.remote).toBe('Remote change')
  expect(drive.uploads).toBe(0)
})

test('download-only accounts and empty replacements use a single explicit pull dialog', async ({ page }) => {
  const { panel, click, drive, local, dialog, confirm } = await setup(page, { canUpload: false })
  await expect(panel.getByRole('button', { name: 'Push' })).toHaveCount(0)
  drive.exists = true
  drive.remote = 'Original'
  await local(drive.remote)
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
  await local('Local edit')
  await click('Check for changes')
  await expect(panel).toContainText('1 local only')
  await expect(panel.getByRole('button', { name: 'Sync all' })).toHaveCount(0)
  await local(drive.remote)
  await settle(page)
  drive.version++
  drive.remote = ''
  await click('Pull')
  await expect(dialog).toContainText('empty')
  await expect(dialog).toContainText('Brief.txt')
  await confirm()
  await expect(panel).toContainText('Pulled 1')
  expect(await local()).toBe('')
  expect(Object.values(await backups(page))).toEqual(['Original'])
})

test('Push never pulls and empty pushes require confirmation', async ({ page }) => {
  const { panel, click, drive, local, dialog, confirm } = await setup(page)
  drive.exists = true
  drive.remote = 'Original'
  await click('Push')
  await expect(panel.getByRole('button', { name: 'Pull', exact: true })).toContainText('1')
  await expect(local()).rejects.toThrow()
  await click('Pull')
  await confirm()
  await expect(panel).toContainText('Pulled 1')
  await local('')
  await click('Push')
  await expect(dialog).toContainText('empty')
  await expect(dialog.getByRole('note')).toHaveCount(0)
  expect(drive.uploads).toBe(0)
  await confirm()
  await expect(panel).toContainText('Pushed 1')
  expect(drive.remote).toBe('')
})

test('a competing local create and a failed backup both stop sync before overwriting either side', async ({ page }) => {
  const { panel, drive, click, local, dialog, confirm } = await setup(page)
  drive.exists = true
  drive.remote = 'Drive original'
  await click('Pull')
  await expect(dialog).toBeVisible()
  await local('Other app created this')
  await confirm()
  await expect(panel.getByRole('alert')).toContainText('Local folder changed')
  expect(await local()).toBe('Other app created this')
  await click('Pull')
  await expect(panel).toContainText('1 conflict')

  await local(drive.remote)
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
  await local('New local draft')
  await page.evaluate(() => {
    const proto = FileSystemWritableFileStream.prototype
    const write = proto.write
    proto.write = async () => {
      proto.write = write
      throw new Error('Disk full during backup')
    }
  })
  await click('Push')
  await expect(panel.getByRole('alert')).toContainText('Disk full during backup')
  expect(drive.uploads).toBe(0)
  expect(drive.remote).toBe('Drive original')
  expect(await local()).toBe('New local draft')
  await click('Push')
  await expect(panel).toContainText('Pushed 1')
})

test('reopens after an interrupted upload without sending the same edit twice', async ({ page }) => {
  const { panel, drive, click, local, confirm } = await setup(page)
  drive.exists = true
  drive.remote = 'Drive original'
  await click('Pull')
  await confirm()
  await expect(panel).toContainText('Pulled 1')
  await local('Committed edit')
  drive.holdReply = true
  await click('Push')
  await expect.poll(() => drive.remote).toBe('Committed edit')
  // Destroy the document before the response can checkpoint the new baseline.
  await page.goto('about:blank')
  drive.holdReply = false
  await page.goto('/settings/volumes?volume=demo')
  await click('Push')
  await expect(panel).toContainText('No changes to sync')
  expect(drive.uploads).toBe(1)
  expect(await local()).toBe('Committed edit')
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
})

test('a competing browser writer cannot publish through the exclusive download stream', async ({ page }) => {
  const { panel, drive, click, local, name, dialog, confirm } = await setup(page)
  drive.exists = true
  drive.remote = 'First download'
  await click('Pull')
  await expect(dialog).toContainText('1 download')
  await page.evaluate(async name => {
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop')
    const proto = FileSystemWritableFileStream.prototype
    const close = proto.close
    proto.close = async function () {
      proto.close = close
      const competing = await folder.getFileHandle(name, { create: true })
      try {
        const editor = await competing.createWritable()
        await editor.abort()
        throw new Error('Expected an exclusive lock')
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'NoModificationAllowedError')) throw err
      }
      return close.call(this)
    }
  }, name)
  await confirm()
  await expect(panel).toContainText('Pulled 1')
  expect(await local()).toBe('First download')
  expect(drive.uploads).toBe(0)
})

test('one bad file does not block independent downloads, including nested Unicode names', async ({ page }) => {
  const { panel, click, confirm, dialog } = await setup(page)
  const names = ["Design/Editor's résumé (1).txt", 'Design/图纸.md', 'README', 'src/tokenizer.py']
  const files = names.map((name, i) => ({ name, file: {
    id: String(i), hash: createHash('sha256').update('x').digest('hex'), size: 1, version: '1',
  } }))
  await page.route('**/api/volume-definitions/demo/sync', route => {
    const req = route.request().postDataJSON()
    if (req.action === 'scan') return route.fulfill({ json: files })
    if (req.name === names[0]) return route.fulfill({ status: 409, json: { error: 'File changed' } })
    return route.fulfill({ body: 'x' })
  })
  await click('Pull')
  await confirm()
  await expect(panel.getByRole('alert')).toContainText('File changed')
  await expect(panel).toContainText('Pulled 3')
  expect(await page.evaluate(async () => {
    const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop')
    const design = await folder.getDirectoryHandle('Design')
    return (await (await design.getFileHandle('图纸.md')).getFile()).text()
  })).toBe('x')
  await click('Pull')
  await expect(dialog).toContainText('1 download')
})

test('persists exclusions, protects text credentials and transfers nested binary data intact', async ({ page }) => {
  const { panel, click } = await setup(page)
  const bytes = Buffer.alloc(1024 * 1024, 0xff)
  bytes[0] = 0
  const uploaded: string[] = []
  await page.route('**/api/volume-definitions/demo/sync', async route => {
    const metadata = route.request().headers()['x-gamut-sync']
    if (!metadata) return route.fallback()
    const { name, size, hash } = uploadMetadata(metadata)
    uploaded.push(name)
    expect(route.request().postDataBuffer()?.equals(bytes)).toBe(true)
    expect(size).toBe(bytes.length)
    expect(hash).toBe(createHash('sha256').update(bytes).digest('hex'))
    return route.fulfill({ json: { id: 'movie', version: '1', hash, size } })
  })
  await page.evaluate(async () => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop')
    const src = await root.getDirectoryHandle('Project', { create: true })
    const data = new Uint8Array(1024 * 1024).fill(255)
    data[0] = 0
    for (const [name, contents] of Object.entries({ 'Movie (图).mp4': data, 'debug.log': 'private', 'api.ts': 'const token = "sk-abcdefghijklmnopqrstuvwxyz123456789"' })) {
      const out = await (await src.getFileHandle(name, { create: true })).createWritable()
      await out.write(contents)
      await out.close()
    }
  })
  await click('Folder sync settings')
  await page.getByRole('textbox', { name: 'Exclude files and folders' }).fill('*.log')
  await page.keyboard.press('Escape')
  await click('Check for changes')
  await expect(panel.getByRole('button', { name: 'Push', exact: true })).toContainText('1')
  await expect(panel).toContainText('1 skipped')
  expect(uploaded).toEqual([])
  await click('Push')
  await expect(panel).toContainText('Pushed 1')
  await panel.getByRole('button', { name: /Sync changes/ }).click()
  await expect(panel.getByTitle('Project/api.ts')).toBeVisible()
  await expect(panel).not.toContainText('debug.log')
  expect(uploaded).toEqual(['Project/Movie (图).mp4'])
  await page.reload()
  await click('Folder sync settings')
  await expect(page.getByRole('textbox', { name: 'Exclude files and folders' })).toHaveValue('*.log')
})

test('cancel stops a transfer batch before a third file starts', async ({ page }) => {
  const { panel, click, confirm } = await setup(page)
  const files = ['one', 'two', 'three'].map(id => ({ name: id + '.pdf', file: {
    id, size: 1, hash: createHash('sha256').update('a').digest('hex'), version: '1',
  } }))
  const downloads: string[] = []
  await page.route('**/api/volume-definitions/demo/sync', route => {
    const req = route.request().postDataJSON()
    if (req.action === 'scan') return route.fulfill({ json: files })
    downloads.push(req.name)
    // Hold both transfers open until the Cancel button aborts the requests.
  })
  await click('Pull')
  await confirm()
  await expect.poll(() => downloads.length).toBe(2)
  await expect(panel).toContainText('0 of 3 complete')
  await click('Cancel')
  await expect(panel).toContainText('Stopped')
  expect(downloads).toHaveLength(2)
})

test('resumes a partial pair after one of two concurrent downloads fails', async ({ page }) => {
  const { panel, click, confirm } = await setup(page)
  const files = ['a', 'b', 'c'].map(id => ({ name: 'src/' + id + '.js', file: {
    id, size: 1, hash: createHash('sha256').update(id).digest('hex'), version: '1',
  } }))
  const downloads: string[] = []
  await page.route('**/api/volume-definitions/demo/sync', route => {
    if (route.request().method() === 'GET') return route.fallback()
    const req = route.request().postDataJSON()
    if (req.action === 'scan') return route.fulfill({ json: files })
    const fail = req.expected.id === 'a' && !downloads.includes('a')
    downloads.push(req.expected.id)
    if (fail) return route.fulfill({ status: 503, json: { error: 'Interrupted' } })
    return route.fulfill({ body: req.expected.id, contentType: 'application/octet-stream' })
  })
  await click('Pull')
  await confirm()
  await expect(panel.getByRole('alert')).toContainText('Interrupted')
  expect(downloads.slice().sort()).toEqual(['a', 'b'])
  await page.reload()
  await click('Pull')
  await expect(page.getByRole('alertdialog')).toContainText('2 downloads')
  await confirm()
  await expect(panel).toContainText('Pulled 2')
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
  expect(downloads.sort()).toEqual(['a', 'a', 'b', 'c'])
})

test('keeps limits visible with the change list closed and resets it on rescan', async ({ page }) => {
  const { panel, click, dialog } = await setup(page)
  await panel.getByRole('button', { name: 'About folder sync' }).hover({ timeout: 4000 })
  await expect(page.getByRole('tooltip')).toContainText('1,000 files')
  await page.keyboard.press('Escape')
  await page.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop')
    const writer = await (await dir.getFileHandle('Movie (图).mp4', { create: true })).createWritable()
    await writer.truncate(25 * 1024 ** 2 + 1)
    await writer.close()
  })
  await page.route('**/api/volume-definitions/demo/sync', route => route.fulfill({ json: [
    { name: 'Too large.zip', oversizedBytes: 26214401 },
    { name: 'Allowed.zip', file: { id: 'ok', size: 26214400, hash: 'a'.repeat(64), version: '1' } },
  ] }))
  await click('Pull')
  const summary = dialog.getByRole('button', { name: /Sync changes/ })
  await expect(summary).toContainText('2 over 25 MiB')
  await expect(summary).toContainText('1 download')
  await expect(dialog.getByRole('list')).toBeHidden()
  await summary.click()
  await expect(dialog.getByRole('list')).toContainText('Movie (图).mp4')
  await expect(dialog.getByRole('list')).toContainText('Too large.zip')
  await expect(dialog.getByText('26,214,401 bytes', { exact: true })).toHaveCount(2)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await click('Pull')
  await expect(summary).toBeVisible()
  await expect(dialog.getByRole('list')).toBeHidden()
  await page.route('**/api/volume-definitions/demo/sync', route => route.fulfill({ json: Array.from({ length: 1000 }, (_, i) => ({
    name: i + '.txt', file: { id: String(i), size: 1, hash: 'b'.repeat(64), version: '1' },
  })) }))
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await click('Pull')
  await expect(panel.getByRole('alert')).toContainText('1,000 files')
  await expect(page.getByRole('alertdialog')).toBeHidden()
})

test('blocks a 17th folder level and recovers after excluding that path', async ({ page }) => {
  const { panel, click } = await setup(page)
  await page.evaluate(async () => {
    let directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop')
    for (let i = 1; i <= 17; i++) directory = await directory.getDirectoryHandle('Level' + i, { create: true })
  })
  await click('Pull')
  await expect(panel.getByRole('alert')).toContainText('16 levels')
  await expect(page.getByRole('alertdialog')).toBeHidden()
  await click('Folder sync settings')
  await page.getByRole('textbox', { name: 'Exclude files and folders' }).fill('Level17')
  await page.keyboard.press('Escape')
  await click('Pull')
  await expect(panel.getByRole('status')).toContainText('No changes to sync')
})

test('explains a blocked Drive scan and allows a clean retry', async ({ page }) => {
  const { panel, click } = await setup(page)
  const error = 'Drive folder exceeds 1 GiB. Exclude files or choose a smaller folder.'
  await page.route('**/api/volume-definitions/demo/sync', route => route.fulfill({ status: 400, json: { error } }), { times: 1 })
  await click('Pull')
  await expect(panel.getByRole('alert')).toHaveText(error)
  await expect(page.getByRole('alertdialog')).toBeHidden()
  await click('Pull')
  await expect(panel.getByRole('status')).toContainText('No changes to sync')
})

test('blocks an oversized listing and a push one byte over the Drive limit', async ({ page }) => {
  const { panel, click, local } = await setup(page)
  await local('x')
  let extra = 1
  let transfers = 0
  await page.route('**/api/volume-definitions/demo/sync', route => {
    if (route.request().headers()['x-gamut-sync'] || route.request().postDataJSON().action !== 'scan') {
      transfers++
      return route.abort()
    }
    return route.fulfill({ json: Array.from({ length: 64 }, (_, i) => ({
      name: i + '.zip', file: { id: String(i), size: 16 * 1024 ** 2 + (i === 0 ? extra : 0), hash: 'b'.repeat(64), version: '1' },
    })) })
  })
  await click('Pull')
  await expect(panel.getByRole('alert')).toContainText('Drive folder exceeds 1 GiB')
  extra = 0
  await click('Push')
  await expect(panel.getByRole('alert')).toContainText('These changes would exceed 1 GiB')
  expect(transfers).toBe(0)
})

test('includes excluded tracked paths in the pairing limit before confirmation', async ({ page }) => {
  const { panel, drive, click, local } = await setup(page)
  drive.exists = true
  drive.remote = 'Same contents'
  await local(drive.remote)
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
  await panel.getByRole('button', { name: 'Folder sync settings' }).click()
  await page.getByRole('textbox', { name: 'Exclude files and folders' }).fill('Brief.txt')
  await page.keyboard.press('Escape')
  await page.route('**/api/volume-definitions/demo/sync', route => route.fulfill({ json: Array.from({ length: 1000 }, (_, i) => ({
    name: i + '.txt', file: { id: String(i), size: 1, hash: 'b'.repeat(64), version: '1' },
  })) }))
  await click('Pull')
  await expect(panel.getByRole('alert')).toContainText('1,000 tracked paths')
  await expect(page.getByRole('alertdialog')).toBeHidden()
})

test('a full recovery folder stops a replacement before modifying the working file', async ({ page }) => {
  const { panel, drive, click, local, confirm } = await setup(page)
  drive.exists = true
  drive.remote = 'Incoming'
  await click('Pull')
  await confirm()
  await expect(panel).toContainText('Pulled 1')
  await settle(page)
  drive.remote = 'Next'
  drive.version++
  await click('Pull')
  await confirm()
  await expect(panel).toContainText('Pulled 1')
  await page.evaluate(async () => {
    // Simulate a large unrelated backup without allocating a GiB in every CI run.
    const laptop = await (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop')
    const recovery = await laptop.getDirectoryHandle('Gamut recovery')
    for await (const dir of recovery.values()) {
      if (dir.kind === 'directory') await dir.getFileHandle('Limit.bin', { create: true })
    }
    const getFile = FileSystemFileHandle.prototype.getFile
    FileSystemFileHandle.prototype.getFile = async function () {
      const file = await getFile.call(this)
      if (this.name === 'Limit.bin') Object.defineProperty(file, 'size', { value: 1024 ** 3 - 'Incoming'.length })
      return file
    }
  })
  drive.remote = 'Last'
  drive.version++
  await click('Pull')
  await confirm()
  await expect(panel.getByRole('alert')).toContainText('Recovery would exceed')
  expect(await local()).toBe('Next')
})

test('resets a damaged pairing without deleting local files', async ({ page }) => {
  const { panel, local, click } = await setup(page)
  await local('still here')
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('gamut-drive-sync')
    open.onsuccess = () => {
      const tx = open.result.transaction('pairs', 'readwrite')
      tx.objectStore('pairs').put({ damaged: true }, 'pair')
      tx.oncomplete = () => { open.result.close(); resolve() }
      tx.onabort = () => reject(tx.error)
    }
  }))
  await page.reload()
  await expect(panel.getByRole('alert')).toContainText('pairing')
  await click('Reset pairing')
  await click('Sync with this computer')
  await expect(panel.getByRole('button', { name: 'Pull' })).toBeVisible()
  expect(await local()).toBe('still here')
})

test('protects a fresh same-content save while the pull dialog is open', async ({ page }) => {
  const { panel, click, drive, dialog, local, confirm } = await setup(page)
  drive.exists = true
  drive.remote = 'Original'
  await local(drive.remote)
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
  drive.remote = 'Changed'
  drive.version++
  await settle(page)
  await click('Pull')
  await expect(dialog).toBeVisible()
  await page.clock.setFixedTime(new Date())
  await local('Original')
  await confirm()
  await expect(panel.getByRole('alert')).toContainText('Recently saved')
  expect(await local()).toBe('Original')
})

test('Push protects a Drive edit that arrives after the scan', async ({ page }) => {
  const { panel, click, drive, local } = await setup(page)
  drive.exists = true
  drive.remote = 'Original'
  await local(drive.remote)
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
  await local('Local edit')
  await page.route('**/api/volume-definitions/demo/sync', route => {
    if (route.request().headers()['x-gamut-sync']) {
      drive.remote = 'Concurrent Drive edit'
      drive.version++
    }
    return route.fallback()
  })
  await click('Push')
  await expect(panel.getByRole('alert')).toContainText('Google Drive changed')
  expect(drive.uploads).toBe(0)
  expect(await local()).toBe('Local edit')
  await click('Push')
  await expect(panel).toContainText('1 conflict')
})

test('forgetting a path missing on both sides survives reload and allows reusing the name', async ({ page }) => {
  const { panel, drive, click, local, dialog, name } = await setup(page)
  drive.exists = true
  drive.remote = 'First project'
  await local(drive.remote)
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
  await page.evaluate(async name => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop')
    await dir.removeEntry(name)
  }, name)
  drive.exists = false
  await page.reload()
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
  await page.reload()
  drive.exists = true
  drive.remote = 'Unrelated new project'
  await click('Pull')
  await expect(dialog).toContainText('1 new file')
  expect(drive.uploads).toBe(0)
})

test('checking once shows both directions without transferring, then Push and Pull stay independent', async ({ page }) => {
  const { panel, click, drive, local, dialog, confirm } = await setup(page)
  drive.exists = true
  drive.remote = 'From Drive'
  await page.evaluate(async () => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop')
    const dir = await root.getDirectoryHandle('Project', { create: true })
    const writer = await (await dir.getFileHandle('Plan.md', { create: true })).createWritable()
    await writer.write('Local draft')
    await writer.close()
  })
  const uploads: string[] = []
  let scans = 0
  await page.route('**/api/volume-definitions/demo/sync', route => {
    const header = route.request().headers()['x-gamut-sync']
    if (!header) {
      if (route.request().postDataJSON()?.action === 'scan') scans++
      return route.fallback()
    }
    const { name, hash, size } = uploadMetadata(header)
    uploads.push(name)
    return route.fulfill({ json: { id: 'plan', size, hash, version: '1' } })
  })
  await click('Check for changes')
  await expect(panel.getByRole('button', { name: 'Push', exact: true })).toContainText('1')
  await expect(panel.getByRole('button', { name: 'Pull', exact: true })).toContainText('1')
  expect(scans).toBe(1)
  await expect(dialog).toBeHidden()
  await expect(local()).rejects.toThrow()
  expect(uploads).toEqual([])
  await expect(panel.getByRole('list')).toBeHidden()
  await panel.getByRole('button', { name: /Sync changes/ }).click()
  await expect(panel.getByTitle('Project/Plan.md')).toContainText('Added')
  await panel.getByRole('button', { name: /Outgoing/ }).click()
  await expect(panel.getByTitle('Project/Plan.md')).toBeHidden()
  await expect(panel.getByRole('list')).toContainText('Brief.txt')
  await expect(panel.getByRole('button', { name: 'Sync all' })).toBeVisible()
  await click('Pull')
  await expect(dialog).not.toContainText('Plan.md')
  await confirm()
  await expect(panel).toContainText('Pulled 1')
  expect(uploads).toEqual([])
  expect(await local()).toBe('From Drive')
  await expect(panel.getByRole('button', { name: 'Push', exact: true })).toContainText('1')
  await click('Push')
  await expect(panel).toContainText('Pushed 1')
  expect(uploads).toEqual(['Project/Plan.md'])
  expect(scans).toBe(3)
})

test('Sync all confirms once and backs up mixed replacements on their respective sides', async ({ page }) => {
  const { panel, click, drive, local, dialog } = await setup(page)
  drive.exists = true
  drive.remote = 'Old brief'
  await local(drive.remote)
  const write = (text: string) => page.evaluate(async text => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Laptop')
    const file = await dir.getFileHandle('Plan.md', { create: true })
    const stream = await file.createWritable()
    await stream.write(text)
    await stream.close()
  }, text)
  await write('Old plan')
  const entry = (name: string, id: string, text: string) => ({
    name, file: { id, version: '1', size: text.length, hash: createHash('sha256').update(text).digest('hex') },
  })
  let plan = 'Old plan'
  await page.route('**/api/volume-definitions/demo/sync', route => {
    const header = route.request().headers()['x-gamut-sync']
    if (header) {
      expect(uploadMetadata(header).name).toBe('Plan.md')
      plan = route.request().postDataBuffer()!.toString()
      return route.fulfill({ json: entry('Plan.md', 'plan', plan).file })
    }
    const input = route.request().postDataJSON()
    if (input.action === 'scan') return route.fulfill({ json: [entry('Brief.txt', 'original', drive.remote), entry('Plan.md', 'plan', plan)] })
    if (input.name === 'Plan.md') return route.fulfill({ body: plan, contentType: 'application/octet-stream' })
    return route.fallback()
  })
  await click('Pull')
  await expect(panel).toContainText('No changes to sync')
  await write('Edited plan')
  drive.remote = 'Edited brief'
  await settle(page)
  await click('Check for changes')
  await click('Sync all')
  await expect(dialog.getByRole('note')).toContainText('Save and close')
  await expect(dialog).toContainText('Push 1 file to Google Drive.')
  await expect(dialog).toContainText('Pull 1 file into Laptop.')
  await expect(dialog).toContainText('1 upload')
  await expect(dialog).toContainText('1 download')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(plan).toBe('Old plan')
  expect(await local()).toBe('Old brief')
  await click('Sync all')
  await dialog.getByRole('button', { name: 'Sync 2 files' }).click()
  await expect(panel).toContainText('Synced 2 files')
  expect(await local()).toBe('Edited brief')
  expect(plan).toBe('Edited plan')
  const copies = await backups(page)
  expect(Object.entries(copies)).toEqual(expect.arrayContaining([
    [expect.stringMatching(/Local\/.*\/Brief.txt$/), 'Old brief'],
    [expect.stringMatching(/Drive\/.*\/Plan.md$/), 'Old plan'],
  ]))
})

test('a local edit after checking turns a pending pull into a conflict', async ({ page }) => {
  const { panel, click, drive, local, dialog } = await setup(page)
  drive.exists = true
  drive.remote = 'Draft'
  await local(drive.remote)
  await click('Push')
  await expect(panel).toContainText('No changes to sync')
  await settle(page)
  drive.remote = 'Agent edit'
  drive.version++
  await click('Check for changes')
  await expect(panel.getByRole('button', { name: 'Pull', exact: true })).toContainText('1')
  await local('Local edit')
  await click('Pull')
  await expect(panel).toContainText('1 conflict')
  await expect(dialog).toBeHidden()
  expect(await local()).toBe('Local edit')
  expect(drive.remote).toBe('Agent edit')
  expect(drive.uploads).toBe(0)
})
