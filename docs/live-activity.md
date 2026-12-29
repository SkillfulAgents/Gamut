# Menu bar Live Activity (macOS 27.3+)

While an agent works or waits for the person, the desktop app shows a Live
Activity in the macOS menu bar: a pill, and a panel a click drops down. With
nothing working, the menu bar has only the tray icon, as before.

- **Pill:** one agent shows its orb and, while it works, the orb's in-app
  working pose (three dots in its colours and shape), held still; several show
  a stack of two orbs and `+N`. Any agent waiting for input puts an
  orange badge on its right (macOS offers no way to tint the pill itself).
- **Panel:** one row per agent (working, waiting, or finished with unread
  results), each opening its session, then a **New task** button that opens
  the quick-dispatch launcher.

macOS only; Live Activities came to the Mac in 27.3. Gated by
`showsMenuBarLiveActivity()` (`src/shared/lib/facts/capabilities.ts`), and the
bridge itself answers `available: false` before 27.3.

## Pieces

| Where | What |
|---|---|
| `native/macos/live-activity/AgentsActivity.swift` | The activity's attributes and state. Compiled into both the bridge and the extension, so ActivityKit matches them by the same type. |
| `native/macos/live-activity/LiveActivityBridge.swift` | `live_activity_apply(json)`: `status`, and `sync` (start, update, or end with `state: null`). Runs in the main process, loaded through koffi: ActivityKit gives an activity to the app whose process requests it. |
| `native/macos/live-activity/extension/` | The widget extension that draws it (`GamutLiveActivity.appex`, in `Contents/PlugIns`). |
| `native/macos/live-activity/orb/` | The agent orb in SwiftUI: a copy of the iOS app's port of the web orb (`orb/README.md`). A change to the web orb belongs in both Swift copies until they share one package. |
| `scripts/build-live-activity.sh` | Builds both into `build/live-activity/`. Needs the macOS 27.3 SDK: `LIVE_ACTIVITY_DEVELOPER_DIR` (an Xcode 27.3's `Contents/Developer`), else the selected Xcode, else one in `/Applications`. Skips without it, and the app has no Live Activity; fails instead with `LIVE_ACTIVITY_REQUIRED=true`. |
| `src/main/live-activity/index.ts` | Wiring for `main/index.ts`. |
| `src/main/live-activity/live-activity-sync.ts` | The service that keeps the activity in line: when to refresh, what macOS refused, what to do on quit. |
| `src/main/live-activity/live-activity-agents.ts` | What it reads from the API. |
| `src/main/live-activity/live-activity-state.ts` | Agents to rows: order, cap, links. |
| `src/main/live-activity/live-activity-bridge.ts` | Loads the dylib with koffi and calls it on a worker thread, one call at a time. |
| `scripts/electron-builder/sign-mac.cjs` | Signs the extension in a release build. |

## Where each view lands

Read from `MenuBarAgent`'s logs (`/usr/bin/log show --predicate 'process == "MenuBarAgent"'`):

- `compactLeading` + `compactTrailing`: the pill. Each side is 24 pt tall on
  screen and drawn at 0.8 scale (30 pt of layout). The menu bar adds 3 pt at
  each end and between the sides; a pill with one side is at least 46 pt wide.
  A side with no view still takes 19 pt, so an empty right side is a
  zero-width view. Measured from the menu bar's accessibility tree: the pill
  is an `AXMenuBarItem` whose identifier starts `live-activity-pill-`, and
  its sides are its `AXGroup`s.
- The `content` closure (the iPhone Lock Screen view, "listItem" to the
  system): the panel. 260–408 pt wide, up to 960 tall, **drawn at 0.8 scale**,
  so it is laid out at Lock Screen sizes.
- `expanded`: the Dynamic Island of the OLED MacBook Pro, not the menu bar.
- `minimal`: when there is room for one side only.
- An update sent with an `AlertConfiguration` drops the panel down and plays a
  sound. The app sends none: OS notifications already announce a waiting agent.

## Rules macOS sets

- **Starting needs a visible window or the frontmost app.** Otherwise the
  request fails with `visibility`, and also while the screen is locked. A
  refused start waits for a window of the app to show or gain focus, or for
  a retry a minute later. Updates and ends work in any state.
- **An activity outlives its process.** `gracefulShutdown()` ends it, early,
  before the containers' long stop. One left by a crash or force quit is
  adopted by the first refresh after launch: updated in place (no window
  needed), or ended.
- **One activity per app.** Each activity gets its own pill, so the app keeps
  exactly one.
- **Only timers move, and only in the panel.** The system's widget renderer
  draws an archived snapshot of the extension's views and moves nothing but
  timer texts. Those tick in the panel while it is open, never in the pill
  (frozen in the foreground or hovered; a hover sends a third-party pill
  nothing; Music's pill moves because it is a private first-party scene).
  Moving the pill by updates costs about 0.4 s of CPU a frame between the
  extension and the renderer (30 updates in 30 s cost 12 s), so it holds the
  orb's still poses.
- **The panel's working dots hop on timers.** Each dot is a timer text in
  `GamutDot<Shape>`, a font whose digits are the dot in that orb shape, raised
  on even digits and resting on odd ones (`scripts/build-live-activity-fonts.py`),
  clipped to its last digit. The three start a third of a second apart, so a
  wave runs through them every two seconds. Fonts the renderer draws: set with
  `.custom(name, size:)`, never `fixedSize:` (it then draws nothing), and the
  glyphs' left side bearings must match their outlines. A timer text can't
  serve as a mask either (it drew nothing as one).
- 4 KB for attributes and state together; the builder caps the rows at six.
- Up to 8 hours per activity (iOS's limit; not yet seen on a Mac). One the
  system ended takes no updates, so the next change replaces it.

## What brings it up

An agent working or waiting for input. Agents with unread results are listed
while it is up but don't hold it there, or it would hardly leave the menu bar.

It refreshes when the agent list the tray is drawn from changes
(`agentStatusSource`: a window pushes it, for the cloud workspace too), on this
computer's notification stream (`isAgentStatusEvent`), and on a target switch.
While it is up it also polls every 15 s, since a session's name and a result
being read announce nothing. With nothing in the menu bar it asks the API
nothing. A refresh is the agent list and the saved order, plus one session
request for each row the panel will list.

An API that can't be reached leaves the activity as it is, and is asked again; one
that answers with an error has nothing to show.

## Development

`electron-vite dev` runs the Electron binary directly, and macOS then sees a
bare process named `Electron`, not an app: ActivityKit refuses it ("App does not
exist"). So, once:

```sh
LIVE_ACTIVITY_DEVELOPER_DIR=/path/to/Xcode-27.3.app/Contents/Developer ./scripts/dev-live-activity.sh
```

builds the extension and installs it into
`node_modules/electron/dist/Electron.app` (again after an Electron reinstall),
giving that Electron.app a bundle id of its own: every checkout's Electron is
`com.github.Electron`, and ActivityKit checks the Info.plist of whichever copy
LaunchServices picks, so another worktree's running dev app otherwise fails our
starts ("Target does not include NSSupportsLiveActivities"). With several dev
apps open, `superagent-dev://` links may also reach another one.
Then start the app through LaunchServices:

```sh
ELECTRON_EXEC_PATH="$PWD/scripts/electron-launchservices.sh" npm run dev:electron
```

Fixtures show fixed states without busy agents (ignored in a packaged app):

```sh
open -g "superagent-dev://live-activity-fixture/one"   # one, one-input, two, many, many-input, overflow, off
```

## Packaging

- `dist:mac` runs `build:live-activity`. The bridge ships as the
  `live-activity` extra resource and the extension as an `extraFiles` entry in
  `Contents/PlugIns`, with `NSSupportsLiveActivities` in the app's Info.plist.
- electron-builder never signs `Contents/PlugIns`, and the build script signs the
  extension ad hoc, which notarization refuses. Our `mac.sign` hook
  (`scripts/electron-builder/sign-mac.cjs`) signs it with the app's own identity,
  from the keychain electron-builder made, and then signs the app as
  electron-builder does by default.
- The build machine needs Xcode 27.3, next to the one it selects for everything
  else. A local build without it succeeds and leaves the feature out. CI sets
  `LIVE_ACTIVITY_REQUIRED` (release, `main` and PR builds), so there it fails and
  lists the Xcodes it found: 0.7.13-rc.1 shipped without the feature because
  the runner's 26.5 SDK only logged a skip.
- **Mac App Store:** left out (`electron-builder.mas.cjs`). The extension needs a
  Store provisioning profile of its own.
