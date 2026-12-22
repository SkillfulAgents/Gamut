import { describe, expect, it } from 'vitest'
import { EMPTY_HASH, planSync, syncName, type SyncFile } from './drive-sync'

const name = 'Brief.txt'
const remote = { id: 'original', version: '1', hash: 'a'.repeat(64) }
const edit = 'b'.repeat(64)
const change = { ...remote, version: '2', hash: 'c'.repeat(64) }
function action(local?: string, file?: SyncFile, base?: SyncFile, upload = true) {
  return planSync(local ? [{ name, hash: local }] : [], file ? [{ name, file }] : [], base ? [{ name, file: base }] : [], upload)[0].action
}

describe('preview manual Drive sync', () => {
  it('pulls a new external file, updates the original after an edit and settles', () => {
    expect(action(undefined, remote, undefined, false)).toBe('Download')
    expect(action(undefined, remote, undefined, true)).toBe('Download')
    expect(action(edit, remote, remote)).toBe('Upload')
    expect(action(change.hash, change, change)).toBe('Unchanged')
    expect(action(remote.hash, change, remote, false)).toBe('Download')
    expect(action(edit)).toBe('Upload')
    expect(action(remote.hash, { ...remote, version: '3' }, remote)).toBe('Unchanged')
    expect(action(edit, { ...remote, version: '3' }, remote)).toBe('Upload')
  })
  it('protects concurrent edits, replacements, missing files and download-only edits', () => {
    expect(action(edit, change, remote)).toBe('Conflict')
    expect(action(edit, { ...remote, id: 'other' }, remote)).toBe('Conflict')
    expect(action(edit, remote)).toBe('Conflict')
    expect(action(change.hash, change, remote)).toBe('Match')
    expect(action(undefined, remote, remote)).toBe('Missing')
    expect(action(edit, undefined, remote)).toBe('Missing')
    expect(action(edit, remote, remote, false)).toBe('Local only')
    expect(action(edit, undefined, undefined, false)).toBe('Local only')
  })
  it('blocks ambiguous paths, unsupported types and unsafe names', () => {
    for (const bad of ['../a.txt', 'a/../b.txt', 'a\\b.txt', '.env.txt', 'CON.txt', 'bad:name', 'bad.', 'bad ']) {
      expect(syncName.safeParse(bad).success).toBe(false)
    }
    expect(planSync([{ name, hash: edit }], [{ name: 'brief.txt', file: remote }], [], true)[0].action).toBe('Skipped')
    expect(planSync([], [{ name, file: remote }, { name, file: change }], [], true)[0].action).toBe('Skipped')
    expect(planSync([{ name, hash: edit }], [{ name }], [], true)[0].action).toBe('Skipped')
    const moved = planSync([], [{ name: 'New.txt', file: remote }], [{ name, file: remote }], true)
    expect(moved.map(row => row.action)).toEqual(['Missing', 'Skipped'])
  })
})

it('pulls inbound revisions when the project has not changed', () => {
  expect(action(remote.hash, change, remote, false)).toBe('Download')
  expect(action(remote.hash, change, remote, true)).toBe('Download')
  expect(action(undefined, change, undefined, false)).toBe('Download')
  expect(action(undefined, change, remote)).toBe('Missing')
})

it('does not redirect writes to a moved original or a name that reuses its old path', () => {
  const rows = planSync([{ name, hash: edit }], [{ name: 'Moved.txt', file: remote }, { name, file: { ...remote, id: 'replacement' } }], [{ name, file: remote }], true)
  expect(rows.map(row => row.action)).toEqual(['Conflict', 'Skipped'])
})

it('keeps a possible local rename out of uploads while allowing an intentional copy', () => {
  const original = { name, file: remote }
  const renamed = { name: 'Moved.txt', hash: remote.hash }
  expect(planSync([renamed], [original], [original], true).map(row => row.action)).toEqual(['Missing', 'Skipped'])
  expect(planSync([{ name, hash: remote.hash }, renamed], [original], [original], true).map(row => row.action)).toEqual(['Unchanged', 'Upload'])
})

describe('project folder sync', () => {
  it('accepts nested text, source, media and document paths', () => {
    for (const ext of 'txt md csv json yml yaml xml tsv log py ts tsx js jsx css html pdf png jpg jpeg svg docx xlsx pptx zip mp3 wav mp4 mov'.split(' ')) {
      expect(syncName.safeParse('Project Assets/sub-dir/example.' + ext).success, ext).toBe(true)
    }
  })
  it('rejects traversal, generated directories and dangerous path components', () => {
    for (const path of ['a/../file.md', '/a.md', 'a//b.md', 'a/.git/b.ts', 'a/CON/file.md', 'Gamut recovery/a.txt', 'a/.env', 'trailing /file.pdf']) {
      expect(syncName.safeParse(path).success, path).toBe(false)
    }
  })
  it('detects collisions between ancestors, not just full filenames', () => {
    expect(planSync([{ name: 'Dir/first.txt', hash: edit }], [{ name: 'dir/other.txt', file: remote }], [], true)
      .map(item => item.action)).toEqual(['Skipped', 'Skipped'])
  })
  it('handles a thousand unchanged files and a single local edit', () => {
    const entries = Array.from({ length: 1000 }, (_, i) => ({ name: 'lib/file' + i + '.ts', file: { ...remote, id: String(i) } }))
    const plan = planSync(entries.map(({ name }, i) => ({ name, hash: i === 700 ? edit : remote.hash })), entries, entries, true)
    expect(plan.filter(item => item.action !== 'Unchanged').map(item => item.name)).toEqual(['lib/file700.ts'])
  })
})

it('accepts portable file names without rewriting them or guessing their contents from words', () => {
  for (const name of ["Q4 (final).pdf", "Fyze's notes.txt", 'Résumé.pdf', '日本語/🌎.md', 'budget & plan.xlsx',
    'src/tokenizer.py', 'tokens.css', 'Secretary notes.txt', 'README', 'Build/plan.md', 'main.go']) {
    expect(syncName.parse(name)).toBe(name)
  }
  expect(syncName.safeParse('🌎'.repeat(65)).success).toBe(false)
  const conflict = planSync([{ name: 'Café.txt', hash: edit }], [{ name: 'Cafe\u0301.txt', file: remote }], [], true)
  expect(conflict.map(row => row.action)).toEqual(['Skipped', 'Skipped'])
})

it('flags empty replacements in either direction but allows a new empty file', () => {
  const empty = { ...change, hash: EMPTY_HASH, size: 0 }
  const base = [{ name, file: remote }]
  expect(planSync([{ name, hash: remote.hash }], [{ name, file: empty }], base, false)[0])
    .toMatchObject({ action: 'Download', confirmEmpty: true })
  expect(planSync([{ name, hash: EMPTY_HASH }], base, base, true)[0])
    .toMatchObject({ action: 'Upload', confirmEmpty: true })
  expect(planSync([], [{ name, file: empty }], [], false)[0].confirmEmpty).toBe(false)
})

it('skips recently saved pull targets without blocking a push or a match', () => {
  const base = [{ name, file: remote }]
  const local = [{ name, hash: remote.hash, recent: true }]
  expect(planSync(local, [{ name, file: change }], base, false)[0].action).toBe('Recently saved')
  expect(planSync(local, base, [], false)[0].action).toBe('Match')
  expect(planSync(local, [], [], true)[0].action).toBe('Upload')
  expect(planSync([{ name, hash: edit, recent: true }], [{ name, file: change }], base, false)[0].action).toBe('Conflict')
})

it('adopts identical replacements and matching moves, forgetting paths absent on both sides', () => {
  const base = [{ name, file: remote }]
  expect(action(remote.hash, { ...remote, id: 'new' }, remote)).toBe('Match')
  expect(action(undefined, undefined, remote)).toBe('Forget')
  const moved = 'moved/Brief.txt'
  expect(planSync([{ name: moved, hash: remote.hash }], [{ name: moved, file: remote }], base, true)
    .map(row => row.action)).toEqual(['Forget', 'Match'])
  expect(planSync([], [{ name: 'moved' }], [{ name: moved, file: remote }], true)[1].action).toBe('Skipped')
})

it('reports both directions from one listing without counting unsafe or read-only uploads', () => {
  const local = [{ name: 'a.txt', hash: edit }, { name: 'c.txt', hash: edit }]
  const drive = [{ name: 'b.txt', file: remote }, { name: 'c.txt', file: { ...change, id: 'other' } }]
  expect(planSync(local, drive, [], true).map(row => row.action)).toEqual(['Upload', 'Download', 'Conflict'])
  expect(planSync(local, drive, [], false).map(row => row.action)).toEqual(['Local only', 'Download', 'Conflict'])
})
