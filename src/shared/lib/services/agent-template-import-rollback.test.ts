import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from '@shared/lib/db/schema'

// Which agents exist is the agents table: one in-memory database per test,
// matching the per-test data dir, so a rolled-back import is judged against
// this test's agents only.
let testDb: ReturnType<typeof drizzle>
let sqlite: InstanceType<typeof Database>
vi.mock('@shared/lib/db', () => ({ get db() { return testDb } }))

import { agents } from '@shared/lib/agent-actor'
import { agentRegistry } from '@shared/lib/agent-actor/registry'
import { createZipBuffer } from '@shared/lib/utils/zip'
import { createAgentFromExistingWorkspace } from './agent-service'
import { importAgentFromTemplate, installAgentFromSkillset } from './agent-template-service'
import { getSkillsetRepoDir } from './skillset-service'

const { stopContainer, getHealthWarnings } = vi.hoisted(() => ({
  stopContainer: vi.fn(async () => {}),
  getHealthWarnings: vi.fn(() => []),
}))
vi.mock('@shared/lib/container/container-host', async () => {
  const { hostFromManagerMock } = await import('@shared/lib/agent-actor/testing/host-from-manager-mock')
  return {
    containerHost: hostFromManagerMock({
      getCachedInfo: () => ({ status: 'stopped', port: null }),
      stopContainer,
      removeClient: vi.fn(),
      getHealthWarnings,
    }),
  }
})

const OWNER = 'owner-1'
const owners = () => testDb.select({ agentSlug: schema.agentAcl.agentSlug, userId: schema.agentAcl.userId, role: schema.agentAcl.role }).from(schema.agentAcl).all()

let testDir: string
beforeEach(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-rollback-'))
  vi.stubEnv('SUPERAGENT_DATA_DIR', testDir)
  sqlite = new Database(':memory:')
  testDb = drizzle(sqlite, { schema })
  migrate(testDb, { migrationsFolder: 'src/shared/lib/db/migrations' })
  testDb.insert(schema.user).values({ id: OWNER, name: 'Owner', email: 'owner@example.com' }).run()
  vi.clearAllMocks()
})
afterEach(async () => {
  for (const { slug } of await agents.list()) await agentRegistry.evict(slug)
  sqlite.close()
  vi.unstubAllEnvs()
  fs.rmSync(testDir, { recursive: true, force: true })
})

const instructions = '---\nname: Import QA\n---\nInstructions.\n'

describe.each(['template', 'full'] as const)('failed %s import cleanup', (mode) => {
  it.each(['buffer', 'file'] as const)('removes the partial agent after a late filename failure from %s', async (source) => {
    const existing = await createAgentFromExistingWorkspace('Existing agent')
    const existingFile = path.join(testDir, 'agents', existing.slug, 'workspace', 'keep.txt')
    fs.writeFileSync(existingFile, 'KEEP_EXISTING_AGENT')
    const before = (await agents.list()).map((agent) => agent.slug)
    const zip = await createZipBuffer({
      'AGENTS.md': instructions,
      'good.txt': 'EXTRACTED_BEFORE_FAILURE',
      ['x'.repeat(270) + '.txt']: 'invalid filename component',
    })
    const zipPath = path.join(testDir, 'upload.agent')
    fs.writeFileSync(zipPath, zip)

    await expect(importAgentFromTemplate(source === 'buffer' ? zip : { filePath: zipPath }, undefined, mode, OWNER))
      .rejects.toThrow(/invalid path|ENAMETOOLONG/i)

    expect((await agents.list()).map((agent) => agent.slug)).toEqual(before)
    expect(fs.readdirSync(path.join(testDir, 'agents'))).toEqual(before)
    expect(owners()).toEqual([])
    expect(fs.readFileSync(existingFile, 'utf8')).toBe('KEEP_EXISTING_AGENT')
    expect(stopContainer).toHaveBeenCalledTimes(1)
    // The uploaded archive belongs to the caller, not rollback.
    expect(fs.readFileSync(zipPath)).toEqual(zip)
  })

  it('rolls back when finalizing the imported agent fails after extraction', async () => {
    getHealthWarnings.mockImplementationOnce(() => { throw new Error('finalization failed') })
    const zip = await createZipBuffer({ 'AGENTS.md': instructions, 'good.txt': 'COMPLETE' })

    await expect(importAgentFromTemplate(zip, undefined, mode)).rejects.toThrow('finalization failed')

    expect((await agents.list()).map((agent) => agent.slug)).toEqual([])
    expect(stopContainer).toHaveBeenCalledTimes(1)
  })

  it('reports rollback failure and preserves the workspace if the container cannot stop', async () => {
    stopContainer.mockRejectedValueOnce(new Error('container stop unavailable'))
    const zip = await createZipBuffer({
      'AGENTS.md': instructions,
      'good.txt': 'PRESERVE_WHILE_CONTAINER_STATE_IS_UNKNOWN',
      ['x'.repeat(270) + '.txt']: 'invalid filename component',
    })

    await expect(importAgentFromTemplate(zip, undefined, mode, OWNER)).rejects.toMatchObject({
      name: 'AggregateError',
      errors: [expect.objectContaining({ code: 'invalid-path' }), expect.objectContaining({ name: 'AgentContainerStopError' })],
      cause: expect.objectContaining({ code: 'invalid-path' }),
    })

    const slugs = (await agents.list()).map((agent) => agent.slug)
    expect(slugs).toHaveLength(1)
    expect(owners()).toEqual([{ agentSlug: slugs[0], userId: OWNER, role: 'owner' }])
    expect(fs.readFileSync(path.join(testDir, 'agents', slugs[0], 'workspace', 'good.txt'), 'utf8'))
      .toBe('PRESERVE_WHILE_CONTAINER_STATE_IS_UNKNOWN')
  })

  it('keeps a successfully imported agent and its complete contents', async () => {
    const zip = await createZipBuffer({ 'AGENTS.md': instructions, 'good.txt': 'COMPLETE' })
    const agent = await importAgentFromTemplate(zip, undefined, mode)
    expect((await agents.list()).map((agent) => agent.slug)).toEqual([agent.slug])
    expect(fs.readFileSync(path.join(testDir, 'agents', agent.slug, 'workspace', 'good.txt'), 'utf8')).toBe('COMPLETE')
    expect(stopContainer).not.toHaveBeenCalled()
  })
})

describe('failed skillset install cleanup', () => {
  it.skipIf(process.getuid?.() === 0)('removes the partial agent and its owner when a template file cannot be copied', async () => {
    const ref = { skillsetId: 'team', skillsetUrl: 'https://github.com/example/team', provider: 'github' } as const
    const repoDir = getSkillsetRepoDir(ref.skillsetId)
    const templateDir = path.join(repoDir, 'agents', 'qa')
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true })
    fs.mkdirSync(templateDir, { recursive: true })
    fs.writeFileSync(path.join(templateDir, 'AGENTS.md'), instructions)
    fs.writeFileSync(path.join(templateDir, 'unreadable.txt'), 'SECRET', { mode: 0o000 })

    await expect(installAgentFromSkillset(ref, 'agents/qa', 'QA', '1.0.0', OWNER)).rejects.toThrow('File is not accessible')

    expect(await agents.list()).toEqual([])
    expect(fs.readdirSync(path.join(testDir, 'agents'))).toEqual([])
    expect(owners()).toEqual([])
  })
})
