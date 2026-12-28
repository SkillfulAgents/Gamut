# Native orb

The agent orb in SwiftUI, for the Live Activity extension: a copy of the iOS
app's `GamutAvatars` package (with the parts of `GamutCore` it needs), itself a
port of the web orb in `src/renderer/components/agents/agent-avatar/`
(`orb-avatar.tsx`, `orb-painter.ts`, `orb-shapes.ts`, `orb-states.ts`,
`orb-working.ts`, `avatar-orbs.ts`).

Copied as is, except that the package imports and the iOS-only
`AgentAvatarState.state(for:)` are left out. A change to the web orb belongs in
both Swift copies until they move to one shared package.
