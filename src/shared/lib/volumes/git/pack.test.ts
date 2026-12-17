import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { decodeCommit, decodeTree, encodeCommit, encodeTree, isGitType, objectSha, type GitObject } from './objects'
import { deflate, readPack, writePack, PackError } from './pack'

const dir = mkdtempSync(path.join(tmpdir(), 'pack-'))
const git = (args: string[], input?: Buffer) => execFileSync('git', ['-C', dir, ...args], { input, env: { ...process.env, GIT_AUTHOR_DATE: '1700000000 +0200', GIT_COMMITTER_DATE: '1700000000 +0200' } })
afterAll(() => rmSync(dir, { recursive: true, force: true }))
const limits = { objects: 1000, objectBytes: 1_000_000, totalBytes: 10_000_000 }

git(['init', '-q', '-b', 'main'])
git(['config', 'user.name', 'A U'])
git(['config', 'user.email', 'a@example.com'])
const big = Array.from({ length: 400 }, (_, i) => `line ${i}\n`).join('')
writeFileSync(path.join(dir, 'a.txt'), big)
writeFileSync(path.join(dir, 'run.sh'), '#!/bin/sh\n')
execFileSync('chmod', ['+x', path.join(dir, 'run.sh')])
git(['add', '.'])
git(['commit', '-qm', 'first'])
writeFileSync(path.join(dir, 'a.txt'), `${big}one more\n`)
git(['commit', '-qam', 'second\n\nbody'])
const shas = git(['rev-list', '--objects', 'main']).toString().trim().split('\n').map(line => line.split(' ')[0])
const read = (sha: string): GitObject => {
  const type = git(['cat-file', '-t', sha]).toString().trim()
  if (!isGitType(type)) throw new Error(type)
  return { type, body: git(['cat-file', type, sha]) }
}

describe('git objects', () => {
  it('hash, encode and decode trees and commits as git does', () => {
    for (const sha of shas) {
      const object = read(sha)
      expect(objectSha(object)).toBe(sha)
      if (object.type === 'tree') expect(encodeTree(decodeTree(object.body).reverse())).toEqual(object.body)
      if (object.type === 'commit') expect(encodeCommit(decodeCommit(object.body))).toEqual(object.body)
    }
  })
})

describe('packs', () => {
  it('reads a pack git wrote with deltas, and git reads the pack this writes', async () => {
    const pack = git(['pack-objects', '--stdout', '-q'], Buffer.from(shas.join('\n')))
    const objects = await readPack(pack, async () => null, limits)
    expect([...objects.keys()].sort()).toEqual([...shas].sort())
    const chunks: Buffer[] = []
    for await (const chunk of writePack(objects.size, [...objects.values()].map(object => ({ type: object.type, size: object.body.length, deflated: deflate(object.body) })))) chunks.push(chunk)
    const ours = Buffer.concat(chunks)
    const out = mkdtempSync(path.join(tmpdir(), 'pack-out-'))
    execFileSync('git', ['init', '-q', '--bare', out])
    execFileSync('git', ['-C', out, 'unpack-objects', '-q'], { input: ours })
    expect(execFileSync('git', ['-C', out, 'cat-file', '-p', shas[0]]).toString()).toContain('second')
    rmSync(out, { recursive: true, force: true })
  })

  it('resolves a thin pack against objects the host has, and refuses one past its limits', async () => {
    const [head, parent] = git(['rev-list', 'main']).toString().trim().split('\n')
    const thin = git(['pack-objects', '--stdout', '-q', '--thin', '--revs'], Buffer.from(`${head}\n^${parent}\n`))
    const have = new Set(git(['rev-list', '--objects', parent]).toString().trim().split('\n').map(line => line.split(' ')[0]))
    const objects = await readPack(thin, async sha => have.has(sha) ? read(sha) : null, limits)
    expect(objects.has(head)).toBe(true)
    await expect(readPack(thin, async () => null, limits)).rejects.toThrow(PackError)
    await expect(readPack(thin, async sha => read(sha), { ...limits, objectBytes: 100 })).rejects.toThrow('over 100 bytes')
  })
})
