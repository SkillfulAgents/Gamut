import { z } from 'zod'
import { isSavedKey } from './saved-workspace'

/**
 * The container's `POST /remove` (serveWorkspaceRequest): the saved entries to remove, each a key
 * inside the workspace, with the R2 version of its object when the container knows it.
 */
export const workspaceRemovalSchema = z.object({
  entries: z.array(z.object({
    key: z.string().refine(isSavedKey, 'not a key inside the workspace'),
    version: z.string().optional(),
  })),
})
