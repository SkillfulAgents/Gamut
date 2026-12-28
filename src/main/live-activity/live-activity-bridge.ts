import fs from 'fs'
import path from 'path'
import type { KoffiFunc } from 'koffi'
import { liveActivityReplySchema, type LiveActivityReply } from './live-activity-schema'
import type { LiveActivityAttributes } from './live-activity-links'
import type { LiveActivityState } from './live-activity-state'

/** Built by scripts/build-live-activity.sh from native/macos/live-activity/LiveActivityBridge.swift. */
export const LIVE_ACTIVITY_BRIDGE_FILE = 'libLiveActivityBridge.dylib'

export type LiveActivityCommand =
  | { op: 'status' }
  | {
      op: 'sync'
      attributes: LiveActivityAttributes
      /** Null ends the activity. */
      state: LiveActivityState | null
    }

export interface LiveActivityBridge {
  apply(command: LiveActivityCommand): Promise<LiveActivityReply>
}

/**
 * The bridge, or null when it was never built (an Xcode without the macOS 27.3
 * SDK skips it) or will not load.
 *
 * Loaded into this process on purpose: ActivityKit attributes an activity to
 * the app whose process requests it, and draws it with that app's extension.
 */
export async function loadLiveActivityBridge(dir: string): Promise<LiveActivityBridge | null> {
  const file = path.join(dir, LIVE_ACTIVITY_BRIDGE_FILE)
  if (!fs.existsSync(file)) return null
  let applyNative: KoffiFunc<(command: string) => string | null>
  try {
    // Imported here rather than at the top: koffi loads its native addon on
    // import and throws when the platform has none.
    const { load } = await import('koffi')
    // `str!` frees the returned reply after converting it.
    applyNative = load(file).func('str! live_activity_apply(str command)') as typeof applyNative
  } catch (error) {
    console.error('[LiveActivity] Failed to load the bridge:', error)
    return null
  }

  // One call at a time, so an end can't overtake the update before it.
  let queue: Promise<unknown> = Promise.resolve()
  return {
    apply(command) {
      const run = queue.then(() => new Promise<LiveActivityReply>((resolve, reject) => {
        applyNative.async(JSON.stringify(command), (err: unknown, reply) => {
          if (err) return reject(err instanceof Error ? err : new Error(String(err)))
          try {
            resolve(liveActivityReplySchema.parse(JSON.parse(reply ?? 'null')))
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        })
      }))
      queue = run.catch(() => {})
      return run
    },
  }
}
