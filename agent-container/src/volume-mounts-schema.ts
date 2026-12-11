import { z } from 'zod';

/** Source capabilities cross the boundary; provider configuration stays on the host. */
export const volumesEnvSchema = z.array(z.object({
  volumeId: z.string().regex(/^[A-Za-z0-9_-]+$/),
  // Each name becomes one folder under /mounts, so it must be a single path segment.
  name: z.string().min(1).refine((name) => name !== '.' && name !== '..' && !/[/\\\0]/.test(name)),
  volumeName: z.string().optional(),
  cacheMode: z.enum(['local', 'remote']).default('local'),
  caseInsensitive: z.boolean().optional(),
  ignoreSize: z.boolean().optional(),
  dirCacheSeconds: z.number().int().positive().optional(),
  readOnly: z.boolean().optional(),
  sourceLabel: z.string().optional(),
  agentNote: z.string().optional(),
  syncLimit: z.object({ bytes: z.number().int().positive(), note: z.string().min(1) }).optional(),
}));

export type ContainerMount = z.infer<typeof volumesEnvSchema>[number];

/** What rclone records for each file it caches. `Dirty` stays true until the file is uploaded. */
export const vfsItemSchema = z.object({ Dirty: z.boolean() });

/** The drives a running container should hold, and the ids it keeps as they are while their source is unwell. `quiet` marks a step whose change a later sync completes, so sessions hear of it once. */
export const volumeSyncSchema = z.object({ volumes: volumesEnvSchema, leave: z.array(z.string()), quiet: z.boolean().default(false) });

export const volumeRecoveryManifestSchema = z.object({
  version: z.literal(1),
  volumeId: z.string(),
  mountPath: z.string(),
  createdAt: z.string(),
});
