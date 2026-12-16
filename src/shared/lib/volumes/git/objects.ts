import { createHash } from 'node:crypto'

export const GIT_TYPES = ['commit', 'tree', 'blob', 'tag'] as const
export type GitType = typeof GIT_TYPES[number]
export const isGitType = (value: string): value is GitType => GIT_TYPES.some(type => type === value)
export interface GitObject { type: GitType; body: Buffer }
export interface TreeEntry { mode: string; name: string; sha: string }
export interface Person { name: string; email: string; time: number; tz: string }
export interface Commit { tree: string; parents: string[]; author: Person; committer: Person; message: string }

export function objectSha({ type, body }: GitObject): string {
  return createHash('sha1').update(`${type} ${body.length}\0`).update(body).digest('hex')
}

/** Git's order: a folder sorts as if its name ended in a slash. */
const sortKey = (entry: TreeEntry) => entry.mode === '40000' ? `${entry.name}/` : entry.name

export function encodeTree(entries: TreeEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) => {
    const [x, y] = [sortKey(a), sortKey(b)]
    return x < y ? -1 : x > y ? 1 : 0
  })
  return Buffer.concat(sorted.flatMap(entry => [Buffer.from(`${entry.mode} ${entry.name}\0`), Buffer.from(entry.sha, 'hex')]))
}

export function decodeTree(body: Buffer): TreeEntry[] {
  const entries: TreeEntry[] = []
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(0x20, at)
    const nul = body.indexOf(0, space)
    if (space < 0 || nul < 0 || nul + 21 > body.length) throw new Error('Malformed tree')
    entries.push({ mode: body.toString('utf8', at, space), name: body.toString('utf8', space + 1, nul), sha: body.toString('hex', nul + 1, nul + 21) })
    at = nul + 21
  }
  return entries
}

const person = (p: Person) => `${p.name} <${p.email}> ${p.time} ${p.tz}`

export function encodeCommit(commit: Commit): Buffer {
  const lines = [`tree ${commit.tree}`, ...commit.parents.map(parent => `parent ${parent}`),
    `author ${person(commit.author)}`, `committer ${person(commit.committer)}`]
  return Buffer.from(`${lines.join('\n')}\n\n${commit.message}`)
}

function parsePerson(value: string): Person {
  const match = /^(.*) <(.*)> (\d+) ([+-]\d{4})$/.exec(value)
  if (!match) throw new Error('Malformed commit identity')
  return { name: match[1], email: match[2], time: Number(match[3]), tz: match[4] }
}

/** Headers git adds that this host never reads (gpgsig, encoding, mergetag) are skipped, continuation lines included. */
export function decodeCommit(body: Buffer): Commit {
  const text = body.toString('utf8')
  const split = text.indexOf('\n\n')
  const headers = (split < 0 ? text : text.slice(0, split)).split('\n')
  const commit: Partial<Commit> & { parents: string[] } = { parents: [] }
  for (const line of headers) {
    if (line.startsWith(' ')) continue
    const space = line.indexOf(' ')
    const [key, value] = [line.slice(0, space), line.slice(space + 1)]
    if (key === 'tree') commit.tree = value
    else if (key === 'parent') commit.parents.push(value)
    else if (key === 'author') commit.author = parsePerson(value)
    else if (key === 'committer') commit.committer = parsePerson(value)
  }
  if (!commit.tree || !commit.author || !commit.committer) throw new Error('Malformed commit')
  return { tree: commit.tree, parents: commit.parents, author: commit.author, committer: commit.committer, message: split < 0 ? '' : text.slice(split + 2) }
}
