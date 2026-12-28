// The app's menu bar Live Activity (macOS 27.3+), for the Electron main
// process. Built into libLiveActivityBridge.dylib by
// scripts/build-live-activity.sh and called through koffi
// (src/main/live-activity/live-activity-bridge.ts). See docs/live-activity.md.
//
// It has to run inside the app's own process: ActivityKit attributes an
// activity to the process that requests it, and draws it with that app's
// widget extension (Contents/PlugIns/GamutLiveActivity.appex).
//
// One C entry point, JSON in and JSON out. koffi runs it on a worker thread, so
// waiting on ActivityKit's async calls here never blocks the main process.

import ActivityKit
import Foundation

private struct Envelope: Decodable {
  let op: String
}

@available(macOS 27.3, *)
private struct SyncCommand: Decodable {
  let attributes: AgentsActivityAttributes
  /// Null ends the activity.
  let state: AgentsActivityAttributes.ContentState?
}

private func reply(_ fields: [String: Any]) -> UnsafeMutablePointer<CChar>? {
  let data = (try? JSONSerialization.data(withJSONObject: fields)) ?? Data("{\"ok\":false,\"error\":\"unencodable reply\"}".utf8)
  return strdup(String(decoding: data, as: UTF8.self))
}

/** Runs async ActivityKit work to completion on this (koffi worker) thread. */
private func wait(_ work: @escaping @Sendable () async -> Void) -> Bool {
  let done = DispatchSemaphore(value: 0)
  Task.detached {
    await work()
    done.signal()
  }
  return done.wait(timeout: .now() + 10) == .success
}

@available(macOS 27.3, *)
private typealias AgentsActivity = Activity<AgentsActivityAttributes>

@available(macOS 27.3, *)
private func status() -> [String: Any] {
  ["ok": true, "available": true, "enabled": ActivityAuthorizationInfo().areActivitiesEnabled, "count": AgentsActivity.activities.count]
}

@available(macOS 27.3, *)
private func endAll() -> Int {
  let activities = AgentsActivity.activities
  if activities.isEmpty { return 0 }
  _ = wait {
    for activity in activities {
      await activity.end(nil, dismissalPolicy: .immediate)
    }
  }
  return activities.count
}

@available(macOS 27.3, *)
private func sync(_ command: SyncCommand) -> [String: Any] {
  var result = status()
  guard let state = command.state else {
    result["action"] = "ended"
    result["ended"] = endAll()
    result["count"] = 0
    return result
  }
  let content = ActivityContent(state: state, staleDate: nil)

  // An activity left from an earlier run (a crash, a force quit) is adopted
  // rather than replaced: an update needs no visible window, a request does.
  // One the system ended (at its time limit) takes no updates, so it is cleared
  // for a new one.
  let existing = AgentsActivity.activities
  let current = existing.first { $0.activityState == .active || $0.activityState == .stale }
  let extras = existing.filter { $0.id != current?.id }
  if current != nil || !extras.isEmpty {
    _ = wait {
      await current?.update(content)
      for extra in extras {
        await extra.end(nil, dismissalPolicy: .immediate)
      }
    }
  }
  if current != nil {
    result["action"] = "updated"
    result["count"] = 1
    return result
  }

  do {
    _ = try AgentsActivity.request(
      attributes: command.attributes, content: content, pushType: nil, style: .standard)
    result["action"] = "started"
    result["count"] = 1
  } catch {
    // ActivityAuthorizationError reads as its case name: `visibility` when the
    // app has no visible window and isn't frontmost, `denied` when the person
    // turned Live Activities off for the app.
    result["ok"] = false
    result["count"] = 0
    result["error"] = String(describing: error)
  }
  return result
}

/**
 * `{"op":"status"}` or `{"op":"sync", attributes, state}`.
 * Returns a malloc'd JSON reply the caller frees: `ok`, `available`, `enabled`,
 * `count`, and for a sync its `action` (started, updated, ended) or `error`.
 */
@_cdecl("live_activity_apply")
public func liveActivityApply(_ json: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>? {
  guard #available(macOS 27.3, *) else {
    return reply(["ok": true, "available": false, "enabled": false, "count": 0])
  }
  let data = Data(String(cString: json).utf8)
  do {
    switch try JSONDecoder().decode(Envelope.self, from: data).op {
    case "status":
      return reply(status())
    case "sync":
      return reply(sync(try JSONDecoder().decode(SyncCommand.self, from: data)))
    case let op:
      return reply(["ok": false, "error": "unknown op \(op)"])
    }
  } catch {
    return reply(["ok": false, "error": "invalid command: \(error)"])
  }
}
