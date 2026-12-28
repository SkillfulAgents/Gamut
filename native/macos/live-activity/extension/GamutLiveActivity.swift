// The widget extension that draws the app's menu bar Live Activity
// (AgentsActivity.swift). Built into GamutLiveActivity.appex by
// scripts/build-live-activity.sh and embedded in Contents/PlugIns.
//
// Where each view lands on a Mac (read from MenuBarAgent's own logs):
// - compactLeading + compactTrailing: the pill in the menu bar;
// - the content closure ("listItem"): the panel a click drops down, 260–408 pt
//   wide and drawn at 0.8 scale, so it is laid out at iPhone Lock Screen sizes;
// - expanded: the Dynamic Island of the OLED MacBook Pro;
// - minimal: when the system has room for only one side.
//
// The system draws an archived snapshot of these views and moves only timer
// texts, and those only in the panel while it is open: the pill holds the
// still poses of the in-app orb (orb/), and the panel's working dots hop on
// timers (HoppingDots). A hover sends a third-party pill nothing; Music's
// moving pill is a private first-party scene.

import ActivityKit
import SwiftUI
import WidgetKit

@main
struct GamutLiveActivityBundle: WidgetBundle {
  var body: some Widget {
    AgentsLiveActivity()
  }
}

private typealias State = AgentsActivityAttributes.ContentState
private typealias Agent = AgentsActivityAttributes.Agent

/// The pill's height on a menu bar, which its avatars fill.
private let pillHeight: CGFloat = 24
/// Added to the menu bar's own 3 pt at the ends of a two-sided pill, to match
/// the 5 pt it gives a one-sided one (2 pt at the sides' 0.8 scale).
private let pillEndInset: CGFloat = 2.5

struct AgentsLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: AgentsActivityAttributes.self) { context in
      Panel(state: context.state, composeURL: context.attributes.composeURL)
        .widgetURL(URL(string: context.attributes.openURL))
    } dynamicIsland: { context in
      let state = context.state
      let attention = state.needsInput
      return DynamicIsland {
        DynamicIslandExpandedRegion(.bottom) {
          Panel(state: state, composeURL: context.attributes.composeURL, compact: true)
        }
      } compactLeading: {
        PillLeading(state: state)
      } compactTrailing: {
        PillTrailing(state: state)
      } minimal: {
        if let first = state.agents.first {
          Orb(agent: first, size: pillHeight)
        }
      }
      .keylineTint(attention ? .orange : nil)
      // 5 pt from each end of the pill to its content, whatever it shows.
      // Measured from the menu bar's accessibility frames: the sides draw at
      // 0.8 scale; the menu bar adds 3 pt at each end and between two sides,
      // or 5 pt at each end round a lone side. A side with no view still
      // takes 19 pt, so an empty right side is a zero-width placeholder,
      // which the menu bar drops.
      .contentMargins(.leading, PillTrailing.isEmpty(state) ? 0 : pillEndInset, for: .compactLeading)
      .contentMargins(.trailing, 0, for: .compactLeading)
      .contentMargins(.leading, 0, for: .compactTrailing)
      .contentMargins(.trailing, pillEndInset, for: .compactTrailing)
      .widgetURL(URL(string: context.attributes.openURL))
    }
  }
}

// MARK: - Pill

/// One agent: its orb. Several: a stack of the first two.
private struct PillLeading: View {
  let state: State
  var body: some View {
    let shown = Array(state.agents.prefix(state.total == 1 ? 1 : 2))
    HStack(spacing: -pillHeight * 0.38) {
      ForEach(shown) { agent in
        Orb(agent: agent, size: pillHeight)
          // An outline in the pill's black separates the stacked orbs.
          .background(OrbOutline(shape: Orb.look(agent).1).fill(Color.black).padding(-1.5))
      }
    }
  }
}

/// One agent: what it is doing. More than two: how many more than the stack
/// shows. Two, none waiting: nothing (`isEmpty`).
///
/// An agent waiting for input turns this side into an orange badge. macOS
/// offers no way to tint the pill itself (only its keyline), and a slot's
/// background fills only its own box, shorter than the pill.
private struct PillTrailing: View {
  let state: State
  var body: some View {
    if state.needsInput {
      Group {
        if state.total > 2 {
          Text("+\(state.total - 2)").font(.system(size: 14, weight: .bold)).monospacedDigit()
        } else {
          Image(systemName: "hand.raised.fill").font(.system(size: 12, weight: .bold))
        }
      }
      .foregroundStyle(.white)
      .padding(.horizontal, 7)
      .frame(minWidth: 26, minHeight: 20)
      .background(Capsule().fill(Color.orange))
    } else if state.total == 1, let agent = state.agents.first {
      switch agent.status {
      case .working, .needsInput: OrbDots(agent: agent, size: pillHeight)
      case .done: Image(systemName: "checkmark").font(.system(size: 15, weight: .bold)).foregroundStyle(.white)
      }
    } else if state.total > 2 {
      Text("+\(state.total - 2)").font(.system(size: 16, weight: .semibold)).monospacedDigit().foregroundStyle(.white)
    } else {
      // Zero wide, so the menu bar drops this side; no view would leave 19 pt.
      Color.clear.frame(width: 0, height: pillHeight)
    }
  }

  /// Nothing to show on the right: two agents, none waiting.
  static func isEmpty(_ state: State) -> Bool {
    state.total == 2 && !state.needsInput
  }
}

// MARK: - Panel

/// The panel a click on the pill drops down: one row per agent, then compose.
private struct Panel: View {
  let state: State
  let composeURL: String
  var compact = false

  var body: some View {
    VStack(alignment: .leading, spacing: compact ? 8 : 12) {
      ForEach(state.agents) { agent in
        Link(destination: URL(string: agent.url)!) { Row(agent: agent, compact: compact) }
      }
      if state.moreCount > 0 {
        Text("+\(state.moreCount) more")
          .font(.system(size: compact ? 13 : 15))
          .foregroundStyle(.secondary)
          .padding(.leading, compact ? 0 : 52)
      }
      Link(destination: URL(string: composeURL)!) {
        HStack(spacing: 8) {
          Image(systemName: "square.and.pencil")
          Text("New task")
        }
        .font(.system(size: compact ? 14 : 17, weight: .semibold))
        .frame(maxWidth: .infinity)
        .padding(.vertical, compact ? 7 : 11)
        .background(.white.opacity(0.14), in: Capsule())
      }
    }
    .padding(compact ? 4 : 18)
    .frame(minWidth: compact ? nil : 380)
  }
}

private struct Row: View {
  let agent: Agent
  let compact: Bool
  var body: some View {
    HStack(spacing: compact ? 10 : 14) {
      Orb(agent: agent, size: compact ? 28 : 40)
      VStack(alignment: .leading, spacing: 2) {
        Text(agent.name).font(.system(size: compact ? 14 : 18, weight: .semibold)).lineLimit(1)
        Text(agent.detail).font(.system(size: compact ? 12 : 15)).foregroundStyle(.secondary).lineLimit(1)
      }
      Spacer(minLength: 8)
      switch agent.status {
      case .working:
        HoppingDots(agent: agent, size: compact ? 28 : 36)
      case .needsInput:
        Text("Needs input").font(.system(size: compact ? 12 : 15, weight: .semibold)).foregroundStyle(.orange)
      case .done:
        Image(systemName: "checkmark.circle.fill").font(.system(size: compact ? 15 : 19)).foregroundStyle(.green)
      }
    }
  }
}

// MARK: - Orb

/// An agent's orb (orb/, the native port of the web orb), in the still pose of
/// what it is doing. An unknown colourway or shape falls back to a grey circle.
private struct Orb: View {
  let agent: Agent
  let size: CGFloat

  var body: some View {
    let (colors, shape) = Self.look(agent)
    OrbArt(colors: colors, shape: shape, size: size,
           frame: .still(Self.pose(agent.status), phi: AvatarIdentity.restingPhi(for: agent.id)))
  }

  static func look(_ agent: Agent) -> (OrbColorway, OrbShape) {
    let avatar = AgentAvatar(color: agent.color, shape: agent.shape)
    let grey = OrbColorway.defaults.first { $0.id == "tonal-grey" }!
    return (avatar.colorway ?? grey, avatar.orbShape ?? .circle)
  }

  static func pose(_ status: Agent.Status) -> AgentAvatarState {
    switch status {
    // The still needs-input pose centres the face, which reads as a blank
    // disc at this size; the orange badge says it instead.
    case .working, .needsInput: .idle
    case .done: .done
    }
  }
}

/// The in-app working pose: the orb become three dots, in its colours and
/// shape, held still at a moment when all three rest. Held still on purpose:
/// timers don't tick in the menu bar, and moving it by updates costs about
/// 0.4 s of CPU a frame (docs/live-activity.md).
private struct OrbDots: View {
  let agent: Agent
  let size: CGFloat

  var body: some View {
    let (colors, shape) = Orb.look(agent)
    OrbArt(colors: colors, shape: shape, size: size, frame: Self.resting(size: size, agent: agent))
  }

  /// All three dots resting (a moment of orb-working.ts's loop).
  static func resting(size: CGFloat, agent: Agent) -> OrbFrame {
    .working(2.40625, diameter: size, phi: AvatarIdentity.restingPhi(for: agent.id))
  }

  /// orb-working.ts's dot unit: dots, gaps and hops scale with the diameter.
  static func unit(_ diameter: CGFloat) -> CGFloat {
    max(0.2, 7.0 / 26 + (diameter - 27) * (1 - 7.0 / 26) / (150 - 27))
  }
}

/// The working dots for the panel, hopping in turn. The only thing that moves
/// in a Live Activity is a timer text, and the panel's tick while it is open
/// (the pill's never do; a timer can't serve as a mask either). So each dot is
/// a timer text in GamutDot<Shape>, a font whose digits are the dot in the
/// orb's shape, raised on even digits and resting on odd ones
/// (scripts/build-live-activity-fonts.py), clipped to its last digit. A dot
/// flips once a second; the three start a third of a second apart, so a wave
/// runs through them every two seconds, stepping every third of a second.
private struct HoppingDots: View {
  let agent: Agent
  let size: CGFloat

  var body: some View {
    let (colors, shape) = Orb.look(agent)
    // A glyph is one gap wide, so the three sit where OrbDots draws its dots.
    let slot = 35 * OrbDots.unit(size)
    let fill = Color(rgb: Self.mix(colors.faceA, colors.faceB))
    let start = Date()
    HStack(spacing: 0) {
      ForEach(0..<3, id: \.self) { i in
        Text(timerInterval: start.addingTimeInterval(Double(i) / 3)...Date.distantFuture,
             countsDown: false, showsHours: false)
          // `size:`, never `fixedSize:`: the system's renderer draws nothing
          // for a custom font with a fixed size.
          .font(.custom("GamutDot" + shape.rawValue.capitalized, size: slot))
          .foregroundStyle(fill)
          .multilineTextAlignment(.trailing)
          .lineLimit(1)
          // Only the last digit shows: right-aligned, clipped to one cell.
          .frame(width: slot * 8, alignment: .trailing)
          .frame(width: slot, height: size, alignment: .trailing)
          .clipped()
      }
    }
    .frame(width: size, height: size)
  }

  /// Halfway between the orb's two face colours: the dots' gradient, as one.
  static func mix(_ a: UInt32, _ b: UInt32) -> UInt32 {
    [16, 8, 0].reduce(UInt32(0)) { value, shift in
      value | ((((a >> shift) & 255) + ((b >> shift) & 255)) / 2) << shift
    }
  }
}
