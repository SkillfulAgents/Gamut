import { describe, expect, it } from 'vitest'
import { PURGE_DRIVE_TASK, PurgeDriveTask } from './purge-drive-task'

describe('PurgeDriveTask', () => {
  it('purges the drive named in its payload', async () => {
    const purged: string[] = []
    const task = new PurgeDriveTask(async (drive) => void purged.push(drive))
    expect(await task.execute(task.payloadSchema.parse({ drive: 'drive-1' }))).toEqual({ kind: 'done' })
    expect(purged).toEqual(['drive-1'])
    expect(task.type).toBe(PURGE_DRIVE_TASK)
  })

  it('lets a failed purge fail, so the task manager tries it again by its retry policy', async () => {
    const task = new PurgeDriveTask(async () => {
      throw new Error('the object is unreachable')
    })
    await expect(task.execute({ drive: 'drive-1' })).rejects.toThrow('the object is unreachable')
    expect(task.retryPolicy.maxAttempts).toBeGreaterThan(1)
  })
})
