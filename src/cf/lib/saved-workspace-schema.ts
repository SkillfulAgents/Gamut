import { z } from 'zod'
import { isSavedKey, isWorkspacePath } from './saved-workspace'

/**
 * The container's `POST /remove` (serveWorkspaceRequest): the saved entries to remove, each a key
 * inside the workspace, with the R2 version of its object when the container knows it.
 */
export const workspaceRemovalSchema = z.object({
  // A group of mutually dependent folder replacements is recorded together and applied on exit.
  afterExit: z.boolean().optional(),
  entries: z.array(z.object({
    key: z.string().refine(isSavedKey, 'not a key inside the workspace'),
    version: z.string().optional(),
  })),
})

/** The container's `POST /move`: saved files it moved, each a path inside the workspace (WorkspaceMove). */
export const workspaceMoveSchema = z.object({
  moves: z.array(z.object({
    from: z.string().refine(isWorkspacePath, 'not a path inside the workspace'),
    fromVersion: z.string(),
    to: z.string().refine(isWorkspacePath, 'not a path inside the workspace'),
    toVersion: z.string().nullable(),
    keepSource: z.boolean(),
  })),
})

/**
 * The container's `POST /pack/plan`: the files it can pack as it stops, so the agent's object picks
 * those the next start keeps on its disk (coldFiles).
 */
export const workspacePackPlanSchema = z.object({
  files: z.array(z.object({
    path: z.string().refine(isWorkspacePath, 'not a path inside the workspace'),
    size: z.number().int().nonnegative(),
    mtimeMs: z.number().optional(),
  })),
})

/**
 * The container's `POST /pack/seal`: the pack it stored as its last act (container/workspace-pack.mjs),
 * and the files whose version the store gives only once it has exited.
 */
export const workspacePackSealSchema = z.object({
  generation: z.string().uuid(),
  stale: z.array(z.string().refine(isWorkspacePath, 'not a path inside the workspace')),
  mounted: z.boolean().optional(),
})

const packPath = z.string().refine(isWorkspacePath, 'not a path inside the workspace')
const packEntry = { path: packPath, mode: z.number().nullable(), version: z.string().optional(), packed: z.boolean() }

/** A pack's manifest (container/workspace-pack.mjs packManifest): each saved entry, and whether the pack holds it. */
export const workspacePackManifestSchema = z.object({
  entries: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('file'), ...packEntry, size: z.number().int().nonnegative(), mtimeMs: z.number().optional() }),
    z.object({ kind: z.literal('dir'), ...packEntry }),
    z.object({ kind: z.literal('symlink'), ...packEntry, target: z.string() }),
  ])),
})
