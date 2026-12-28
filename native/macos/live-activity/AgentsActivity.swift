// The app's one Live Activity, as both sides see it: the bridge the main
// process loads (LiveActivityBridge.swift) starts and updates it, and the
// widget extension (extension/GamutLiveActivity.swift) draws it. Compiled into
// both, so the two always agree on the type ActivityKit matches them by.
//
// One activity for the whole app, never one per agent: macOS gives every
// activity its own pill in the menu bar, so per-agent activities would line up
// several pills instead of one stack.

import ActivityKit
import Foundation

@available(macOS 27.3, *)
struct AgentsActivityAttributes: ActivityAttributes {
  /// Opens the app (a click anywhere that isn't a row or the compose button).
  var openURL: String
  /// Opens the quick-dispatch launcher.
  var composeURL: String

  struct ContentState: Codable, Hashable {
    /// The agents to show, in order. The main process caps the list so the
    /// payload stays well inside ActivityKit's 4 KB.
    var agents: [Agent]
    /// Agents beyond `agents`.
    var moreCount: Int
  }

  struct Agent: Codable, Hashable, Identifiable {
    enum Status: String, Codable {
      case working
      case needsInput
      case done
    }

    /// The agent's slug.
    var id: String
    var name: String
    /// What it is on: the session's name.
    var detail: String
    /// AgentAvatar color and shape ids (src/shared/lib/types/agent-avatar.ts).
    var color: String
    var shape: String
    var status: Status
    /// Where a click on the row goes: the session, or the agent.
    var url: String
  }
}

@available(macOS 27.3, *)
extension AgentsActivityAttributes.ContentState {
  var total: Int { agents.count + moreCount }
  /// Any agent waiting for the person puts the orange badge on the pill.
  var needsInput: Bool { agents.contains { $0.status == .needsInput } }
}
