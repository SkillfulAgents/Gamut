import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { duplicateAgent } from './agent-package-import'
import { exportAgentFull, exportAgentTemplate } from './agent-template-service'

const h = vi.hoisted(() => ({ stalled: false, announce: vi.fn(), dir: '', imported: [] as { bytes: string; mode: string; name?: string }[] }))
vi.mock('@shared/lib/utils/file-storage', () => ({ getTempUploadsDir: () => h.dir }))
vi.mock('@shared/lib/db', () => ({ db: {} }))
vi.mock('@shared/lib/auth/mode', () => ({ isAuthMode: () => false }))
vi.mock('./agent-service', () => ({ deleteAgent: vi.fn() }))
vi.mock('./collaboration-events', () => ({ announceAgentCreated: h.announce }))
vi.mock('./audit-log-service', () => ({ logAuditEvent: vi.fn(async () => {}) }))
vi.mock('./agent-template-service', () => ({
  exportAgentFull: vi.fn(async (_slug: string, signal: AbortSignal) => h.stalled
    ? new Readable({ read() {}, signal })
    : Readable.from([Buffer.from('full-zip')])),
  exportAgentTemplate: vi.fn(async () => Readable.from((async function* () {
    yield Buffer.from('part')
    throw new Error('export failed')
  })())),
  importAgentFromTemplate: vi.fn(async (zip: { filePath: string }, name: string | undefined, mode: string) => {
    h.imported.push({ bytes: fs.readFileSync(zip.filePath, 'utf8'), mode, name })
    return { slug: 'copy-slug', name }
  }),
  hasOnboardingSkill: vi.fn(async () => ({ hasOnboarding: false })),
  getAgentTemplatePrompt: vi.fn(async () => undefined),
}))

beforeEach(() => { vi.mocked(exportAgentFull).mockClear(); h.stalled = false; h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dup-')); h.imported = [] })
afterEach(() => fs.rmSync(h.dir, { recursive: true, force: true }))

describe('duplicateAgent', () => {
  it('imports the exported package as "<name> (copy)" and removes the temp file', async () => {
    const copy = await duplicateAgent('u1', { slug: 'sales', name: 'Sales' }, 'full')
    expect(copy).toMatchObject({ slug: 'copy-slug', name: 'Sales (copy)' })
    expect(h.imported).toEqual([{ bytes: 'full-zip', mode: 'full', name: 'Sales (copy)' }])
    expect(fs.readdirSync(h.dir)).toEqual([])
    // The requester's other windows add it to their sidebars.
    expect(h.announce).toHaveBeenCalledWith('copy-slug', ['u1'])
  })

  it('names a template copy "<name> (template copy)"', async () => {
    vi.mocked(exportAgentTemplate).mockResolvedValueOnce(Readable.from([Buffer.from('template-zip')]))
    await duplicateAgent('u1', { slug: 'sales', name: 'Sales' }, 'template')
    expect(h.imported).toEqual([{ bytes: 'template-zip', mode: 'template', name: 'Sales (template copy)' }])
  })

  it('makes no copy and leaves no temp file when the export fails partway', async () => {
    await expect(duplicateAgent('u1', { slug: 'sales', name: 'Sales' }, 'template')).rejects.toThrow('export failed')
    expect(h.imported).toEqual([])
    expect(fs.readdirSync(h.dir)).toEqual([])
  })

  it('gives up on an export that stops making progress, so the host export slot is freed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      h.stalled = true
      const copying = duplicateAgent('u1', { slug: 'sales', name: 'Sales' }, 'full')
      const failed = expect(copying).rejects.toThrow('The export stopped making progress.')
      // The stall clock starts after real file I/O, which fake timers cannot advance past.
      while (!vi.mocked(exportAgentFull).mock.calls.length) await new Promise((resolve) => setImmediate(resolve))
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      await failed
      expect(h.imported).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps going while the export writes, however long it takes in all', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const zip = new Readable({ read() {} })
      setTimeout(() => zip.push('slow-'), 90_000)
      setTimeout(() => { zip.push('zip'); zip.push(null) }, 180_000)
      vi.mocked(exportAgentFull).mockResolvedValueOnce(zip)
      const copying = duplicateAgent('u1', { slug: 'sales', name: 'Sales' }, 'full')
      while (!vi.mocked(exportAgentFull).mock.calls.length) await new Promise((resolve) => setImmediate(resolve))
      await vi.advanceTimersByTimeAsync(180_000)
      await expect(copying).resolves.toMatchObject({ name: 'Sales (copy)' })
      expect(h.imported).toEqual([{ bytes: 'slow-zip', mode: 'full', name: 'Sales (copy)' }])
    } finally {
      vi.useRealTimers()
    }
  })
})
