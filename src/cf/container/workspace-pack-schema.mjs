import { z } from 'zod'

const packPath = z.string().refine((value) => !value.includes('\0') && value.split('/').every((part) => part && part !== '.' && part !== '..'), 'not a path inside the workspace')
const packEntry = { path: packPath, mode: z.number().nullable(), version: z.string().optional(), packed: z.boolean() }

/** A pack's manifest (container/workspace-pack.mjs packManifest): each saved entry, and whether the pack holds it. */
export const workspacePackManifestSchema = z.object({
  entries: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('file'), ...packEntry, size: z.number().int().nonnegative(), mtimeMs: z.number().optional() }),
    z.object({ kind: z.literal('dir'), ...packEntry }),
    z.object({ kind: z.literal('symlink'), ...packEntry, target: z.string() }),
  ])),
})
