import { z } from 'zod'

export const githubPathSchema = z.string().max(4096).refine(value => value === '' || value.split('/').every(
  part => part !== '' && part !== '.' && part !== '..' && !/[\\\0]/.test(part),
), 'Select a GitHub folder')
const nameSchema = z.string().min(1).refine(value => value !== '.' && value !== '..' && !/[/\\\0]/.test(value))
const branchSchema = z.string().min(1).max(1024).refine(value => [...value].every(char => char.charCodeAt(0) > 32 && char.charCodeAt(0) !== 127))
export const githubOidSchema = z.string().regex(/^[0-9a-f]{40,64}$/)
// Not strict: the stored config also carries the drive's sync state (`github-drive.ts`), which parsing drops.
export const githubVolumeConfigSchema = z.object({
  accountId: z.string().min(1), repoId: z.number().int().positive(), owner: nameSchema, repo: nameSchema,
  branch: branchSchema, path: githubPathSchema,
})
export type GithubVolumeConfig = z.infer<typeof githubVolumeConfigSchema>
export const githubBrowseSchema = z.object({
  accountId: z.string().min(1), repoId: z.coerce.number().int().positive().optional(),
  branch: branchSchema.optional(), path: githubPathSchema.optional(),
}).refine(value => !value.branch || value.repoId !== undefined, 'Select a repository first')
  .refine(value => value.path === undefined || value.branch !== undefined, 'Select a branch first')

export const githubRepoSchema = z.object({ id: z.number().int().positive(), name: nameSchema, owner: z.object({ login: nameSchema }) })
export const githubReposSchema = z.array(githubRepoSchema)
export const githubBranchesSchema = z.array(z.object({ name: branchSchema }))
export const githubErrorSchema = z.object({ message: z.string(), errors: z.array(z.object({ message: z.string().optional() })).optional().catch(undefined) })
export const githubHeadSchema = z.object({ object: z.object({ sha: githubOidSchema }) })
export const githubBlobSchema = z.object({ encoding: z.literal('base64'), content: z.string() })
export const githubTreeEntrySchema = z.object({
  path: githubPathSchema.refine(value => value !== ''), sha: githubOidSchema, mode: z.string(),
  type: z.enum(['blob', 'tree', 'commit']), size: z.number().int().nonnegative().optional(),
})
export type GithubTreeEntry = z.infer<typeof githubTreeEntrySchema>
export const githubTreeSchema = z.object({
  tree: z.array(githubTreeEntrySchema.extend({ path: z.string() }))
    .transform(entries => entries.filter(entry => !/[\\\0]/.test(entry.path)))
    .pipe(z.array(githubTreeEntrySchema)),
  truncated: z.boolean(),
})
const githubPersonSchema = z.object({ name: z.string(), email: z.string(), date: z.iso.datetime() })
export const githubCommitInfoSchema = z.object({ tree: z.object({ sha: githubOidSchema }), message: z.string(), author: githubPersonSchema, committer: githubPersonSchema })
export const githubRepoNodeSchema = z.object({ node_id: z.string().min(1) })
export const githubShaSchema = z.object({ sha: githubOidSchema })
export const githubUpdateRefsReplySchema = z.object({
  data: z.object({ updateRefs: z.object({}).passthrough().nullable() }).nullable().optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
})

