import { z } from 'zod'
import pLimit from 'p-limit'
import { getAccountProviderByName } from '@shared/lib/account-providers/provider-factory'
import { WorkspaceFileError } from '@shared/lib/agent-actor/workspace-path'
import { writeProxyAuditEntry } from '@shared/lib/proxy/audit'
import {
  githubBlobSchema, githubBranchesSchema, githubCommitInfoSchema, githubErrorSchema, githubHeadSchema, githubOidSchema, githubPathSchema, githubRepoNodeSchema,
  githubRepoSchema, githubReposSchema, githubShaSchema, githubTreeSchema, githubUpdateRefsReplySchema,
  type GithubTreeEntry, type GithubVolumeConfig,
} from './github-schema'
import { requireAccount, withRemoteAttribution } from './remote-account'
import { RemoteRequestPacer, retryAfterSeconds } from './remote-request-pacer'
import { VolumeError } from './volume-error'

const HOST = 'api.github.com'
const unavailable = (status: 429 | 503, delay?: number) => new VolumeError(status === 429
  ? 'GitHub is busy. Please try again shortly.' : 'GitHub is temporarily unavailable. Please try again.', status, delay)
const pacer = new RemoteRequestPacer(unavailable)

export function requireGithubAccount(accountId: string, creator?: { userId: string | null }) {
  return requireAccount(accountId, 'github', creator)
}

async function responseError(response: Response): Promise<Error> {
  if (response.status === 429 ||
    (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) {
    const reset = Number(response.headers.get('x-ratelimit-reset'))
    return unavailable(429, retryAfterSeconds(response, reset > 0 ? Math.max(0, reset - Date.now() / 1000) : undefined))
  }
  if (response.status === 404) return new WorkspaceFileError('not-found', 'The GitHub repository or branch is unavailable.')
  if (response.status === 401 || response.status === 403) {
    return new WorkspaceFileError('not-accessible', 'GitHub refused access. Check the account connection and branch permissions.')
  }
  if (response.status >= 500 || response.status === 408) return unavailable(503)
  const error = githubErrorSchema.safeParse(await response.json().catch(() => null))
  return new WorkspaceFileError('not-accessible', error.success ? error.data.errors?.find(detail => detail.message)?.message ?? error.data.message : response.statusText)
}

/** A request with a body is a mutation, so the pacer never replays it. `observe` sees each answer's HTTP status.
 * With `etag`, GitHub answers 304 when nothing changed, and that answer is returned, not thrown. */
export async function githubRequest(accountId: string, path: string, body?: unknown,
  { observe, etag }: { observe?: (status: number) => void; etag?: string } = {}): Promise<Response> {
  const headers = new Headers({ Accept: 'application/vnd.github+json' })
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  if (etag) headers.set('If-None-Match', etag)
  const bytes = body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)).buffer
  return withRemoteAttribution(accountId, 'github', account => pacer.run(accountId, body === undefined, async () => {
    let response: Response
    try {
      response = await getAccountProviderByName(account.providerName).makeApiCall({
        providerConnectionId: account.providerConnectionId, toolkitSlug: 'github',
        targetUrl: `https://${HOST}/${path}`, method: bytes ? 'POST' : 'GET', headers,
        body: bytes,
      })
    } catch { throw unavailable(503) }
    observe?.(response.status)
    if (!response.ok && !(etag && response.status === 304)) throw await responseError(response)
    return response
  }))
}

async function json<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  try { return schema.parse(await response.json()) } catch { throw unavailable(503) }
}

export async function githubRepo(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId'>) {
  return json(await githubRequest(config.accountId, `repositories/${config.repoId}`), githubRepoSchema)
}

/** Makes a private repository on the account's own user, with GitHub's first commit so it has a branch to open. */
export async function githubCreateRepo(accountId: string, name: string) {
  let status: number | undefined
  try {
    return await json(await githubRequest(accountId, 'user/repos', { name, private: true, auto_init: true }, { observe: code => { status = code } }), githubRepoSchema)
  } catch (error) {
    if (status === 422 && error instanceof Error && error.message.includes('already exists')) throw new WorkspaceFileError('already-exists', `“${name}” is already used here.`)
    throw error
  }
}

export async function githubHead(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId' | 'branch'>) {
  const response = await githubRequest(config.accountId, `repositories/${config.repoId}/git/ref/heads/${encodeURIComponent(config.branch)}`)
  return (await json(response, githubHeadSchema)).object.sha
}

/** A commit's tree, message, author and committer, as REST reports them (dates in UTC). */
export async function githubCommitInfo(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId'>, sha: string) {
  return json(await githubRequest(config.accountId, `repositories/${config.repoId}/git/commits/${githubOidSchema.parse(sha)}`), githubCommitInfoSchema)
}

/** The branch head and its ETag, or null when the head still matches `etag`. GitHub does not count a 304 against the rate limit. */
export async function githubHeadIfChanged(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId' | 'branch'>, etag: string | null) {
  const response = await githubRequest(config.accountId,
    `repositories/${config.repoId}/git/ref/heads/${encodeURIComponent(config.branch)}`, undefined, etag ? { etag } : {})
  if (response.status === 304) return null
  return { sha: (await json(response, githubHeadSchema)).object.sha, etag: response.headers.get('etag') }
}

async function tree(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId'>, oid: string, recursive = false) {
  const listing = await json(await githubRequest(config.accountId,
    `repositories/${config.repoId}/git/trees/${githubOidSchema.parse(oid)}${recursive ? '?recursive=1' : ''}`), githubTreeSchema)
  if (!recursive && listing.truncated) throw new VolumeError('GitHub returned an incomplete folder listing.', 503)
  return listing
}

/** One folder's entries, by its tree SHA or a commit's. */
export async function githubTreeEntries(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId'>, sha: string): Promise<GithubTreeEntry[]> {
  return (await tree(config, sha)).tree
}

/** The drive folder's tree SHA inside commit or tree `sha`, or undefined when GitHub has no such folder. */
export async function githubFolderSha(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId' | 'path'>, sha: string): Promise<string | undefined> {
  const root = githubPathSchema.parse(config.path)
  let folder: string | undefined = sha
  for (const part of root ? root.split('/') : []) {
    folder = folder && (await tree(config, folder)).tree.find(entry => entry.type === 'tree' && entry.path === part)?.sha
  }
  return folder
}

export async function githubFolder(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId' | 'path'>, sha: string): Promise<GithubTreeEntry[]> {
  const root = githubPathSchema.parse(config.path)
  const folder = await githubFolderSha(config, sha)
  if (!folder) throw new WorkspaceFileError('not-a-directory', 'Select a GitHub folder')
  return (await tree(config, folder)).tree.map(entry => ({ ...entry, path: root ? `${root}/${entry.path}` : entry.path }))
}

const under = (prefix: string, entry: GithubTreeEntry) => ({ ...entry, path: prefix ? `${prefix}/${entry.path}` : entry.path })

/**
 * Every entry under the drive's folder, and the entries beside each folder above it. A folder that fits one
 * recursive listing costs one request. A larger one is listed folder by folder, 8 at a time.
 */
export async function githubTree(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId' | 'path'>, sha: string): Promise<GithubTreeEntry[]> {
  const list = async (folderSha: string) => (await tree(config, folderSha)).tree
  const root = githubPathSchema.parse(config.path)
  const entries: GithubTreeEntry[] = []
  // Each folder above the drive is listed alone: a subfolder drive needs only the files beside its path.
  let prefix = ''
  for (const part of root ? root.split('/') : []) {
    const children = await list(sha)
    entries.push(...children.map(entry => under(prefix, entry)))
    const folder = children.find(entry => entry.type === 'tree' && entry.path === part)
    if (!folder) return entries
    sha = folder.sha
    prefix = prefix ? `${prefix}/${part}` : part
  }
  const recursive = await tree(config, sha, true)
  if (!recursive.truncated) return entries.concat(recursive.tree.map(entry => under(prefix, entry)))
  const limit = pLimit(8)
  let failed = false
  const walk = async (folderSha: string, path: string): Promise<void> => {
    if (failed) return
    const children = await limit(() => failed ? null : list(folderSha).catch(error => { failed = true; throw error }))
    if (!children) return
    await Promise.all(children.map(entry => {
      const child = under(path, entry)
      entries.push(child)
      return entry.type === 'tree' ? walk(entry.sha, child.path) : undefined
    }))
  }
  await walk(sha, prefix).finally(() => limit.clearQueue())
  return entries
}

export async function githubTarball(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId'>, sha: string): Promise<Response> {
  return githubRequest(config.accountId, `repositories/${config.repoId}/tarball/${githubOidSchema.parse(sha)}`)
}

export async function githubBlob(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId'>, sha: string): Promise<Buffer> {
  const response = await githubRequest(config.accountId, `repositories/${config.repoId}/git/blobs/${githubOidSchema.parse(sha)}`)
  const blob = await json(response, githubBlobSchema)
  return Buffer.from(blob.content, 'base64')
}

export async function githubCreateBlob(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId'>, contents: Buffer): Promise<string> {
  const response = await githubRequest(config.accountId, `repositories/${config.repoId}/git/blobs`, { content: contents.toString('base64'), encoding: 'base64' })
  return (await json(response, githubShaSchema)).sha
}

/** `base_tree` with `entries` on top: a null `sha` deletes that path. */
export async function githubCreateTree(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId'>, baseTree: string,
  entries: { path: string; mode: string; type: 'blob'; sha: string | null }[]): Promise<string> {
  const response = await githubRequest(config.accountId, `repositories/${config.repoId}/git/trees`, { base_tree: baseTree, tree: entries })
  return (await json(response, githubShaSchema)).sha
}

export async function githubCreateCommit(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId'>, commit: {
  message: string; tree: string; parents: string[]; author: { name: string; email: string; date: string }
}): Promise<string> {
  const response = await githubRequest(config.accountId, `repositories/${config.repoId}/git/commits`, commit)
  return (await json(response, githubShaSchema)).sha
}

/** GraphQL names a repository by its node id, which REST reports beside the numeric id. */
export async function githubRepoNodeId(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId'>): Promise<string> {
  return (await json(await githubRequest(config.accountId, `repositories/${config.repoId}`), githubRepoNodeSchema)).node_id
}

/** Moves the branch from `before` to `after` only if it is still at `before`. GitHub refuses a stale `before`
 * with an `errors` list inside an HTTP 200, which this throws as a WorkspaceFileError: the caller re-reads the
 * head. Each agent whose changes the move carries gets one audit row, as a Dropbox or Google Drive write does. */
export async function githubUpdateRef(config: GithubVolumeConfig, repositoryId: string, before: string, after: string, agents: string[] = []): Promise<void> {
  await audited(config, agents, async observe => {
    const response = await githubRequest(config.accountId, 'graphql', {
      query: 'mutation($i:UpdateRefsInput!){updateRefs(input:$i){clientMutationId}}',
      variables: { i: { repositoryId, refUpdates: [{ name: `refs/heads/${config.branch}`, beforeOid: before, afterOid: after }] } },
    }, { observe })
    const reply = await json(response, githubUpdateRefsReplySchema)
    if (reply.errors?.length || !reply.data?.updateRefs) {
      throw new WorkspaceFileError('not-accessible', `GitHub refused the push: ${reply.errors?.[0]?.message ?? 'the branch did not move'}`)
    }
  })
}

async function audited<T>(config: GithubVolumeConfig, agents: string[], run: (observe: (status: number) => void) => Promise<T>): Promise<T> {
  const start = Date.now()
  let statusCode: number | undefined
  let errorMessage: string | undefined
  try {
    return await run(status => { statusCode = status })
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : 'GitHub drive push failed'
    throw error
  } finally {
    for (const agentSlug of agents) {
      await writeProxyAuditEntry({
        agentSlug, accountId: config.accountId, toolkit: 'github', targetHost: HOST, targetPath: 'graphql', method: 'POST',
        statusCode, durationMs: Date.now() - start, policyDecision: 'allow', ...(errorMessage ? { errorMessage } : {}),
      }, { analytics: false })
    }
  }
}

async function pages<T>(accountId: string, endpoint: string, schema: z.ZodType<T[]>): Promise<T[]> {
  const entries: T[] = []
  for (let page = 1; ; page++) {
    const batch = await json(await githubRequest(accountId, `${endpoint}&page=${page}`), schema)
    entries.push(...batch)
    if (batch.length < 100) return entries
  }
}

export async function githubRepos(accountId: string) {
  return pages(accountId, 'user/repos?per_page=100&sort=full_name', githubReposSchema)
}

export async function githubBranches(config: Pick<GithubVolumeConfig, 'accountId' | 'repoId'>) {
  return pages(config.accountId, `repositories/${config.repoId}/branches?per_page=100`, githubBranchesSchema)
}
