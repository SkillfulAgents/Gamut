# A browser that closes without the agent

The agent's browser can go away without the agent closing it:

- a cloud provider ends its session (Browserbase at the project's timeout, five minutes on the free plan; Steel at the session's);
- the container's own Chrome crashes;
- the user quits the Chrome on their computer, or closes its last window.

Each case goes down one path: the container notices, closes the browser, and tells each session that was on it which tabs it had. The agent decides whether, when and what to open again. Before this, a cloud browser that ended left the container reporting it active, the viewer reconnecting to it, and the agent's next call failing with a connection error with nothing saying why. A Chrome the user quit was noticed by the host, but the agent was never told.

## Noticing

The watch is in `agent-container/src/browser-watch.ts`. While any browser is open, the container holds one auxiliary browser-level CDP connection to it. The only other connections are agent-browser's (one per session) and a viewer's screencast (while someone watches).

The watch turns on target discovery, so it keeps the browser's pages (URL, title, order) without asking a browser that may no longer answer. It sends nothing else on the connection, because a command could count as activity to a provider that times out idle sessions. The one exception is a probe after a browser call failed, since a socket can be gone without its close ever arriving.

Anything else that must hear the browser while it is open rides on that connection instead of opening its own. `watch.use(rider)` hands the rider every connection the watch makes. The rider subscribes to the events it needs and sets what it needs, but never closes the connection. The download watcher (`download-watcher.ts`) is one rider, for a cloud browser and the container's Chrome; Chrome on the host saves downloads from its own preferences and needs none.

When the first connect fails, `ensure()` tries again before browser actions, at most once every 30 s. When the last session leaves, the browser is left running but inactive, and the next session launches it again. The connection stays open until then, so a download under way still lands. No loss is looked for in that state.

## Deciding

When the connection drops, `checkBrowserLoss` (`browser-loss-check.ts`) decides what happened. It looks at once, then again at 2, 5 and 15 s:

- **The watch reconnects.** It was the socket, not the browser, and nothing changes.
- **Whoever can tell says the browser is gone.** For the container's Chrome that is its own endpoint, which refuses. For the others it is the host (`POST /api/browser/host-browser-state`, which calls the provider's `sessionState`):
  - a cloud provider says its session ended. Browserbase reports an ended session's status, and the platform proxy answers 404 for one, which counts as ended too. The cause is `ended`;
  - for Chrome on the user's computer, the host checks Chrome's process itself (`ChromeProvider.sessionState`), so a Chrome that exited reads as ended before the host's own once-a-second poll on macOS notices. The cause is `exited`, as for the container's Chrome.
- **Nobody answers for about 22 seconds.** A cloud browser or the container's Chrome is taken as gone (`unreachable`). Chrome on the user's computer is not: there, silence more likely means the way to the host failed, and closing would shut a Chrome the user may be looking at. The check ends, and the watch connects again before the next action (`rearm`).

A page that closed up to two seconds before the drop still counts as open. A browser shutting down closes its pages one by one before its socket goes.

The connection does not drop when the user closes Chrome's last window on macOS, because Chrome keeps running with no window. The screencast notices that case: it finds no page left, twice over, and Chrome itself confirms it (`browser-liveness.ts`). It only runs while someone is watching the drawer. The cause is `no-pages`.

The host takes no part in noticing beyond answering `sessionState`. When its Chrome exits, it only releases what it held for it (the CDP proxy, the profile lock, the instance).

## Closing it, and telling the agent

Every case ends in `handleBrowserLoss` (`server.ts`):

- each viewer is sent `browser_closed` before its socket closes, so it does not reconnect;
- each session's stream gets `browser_active: false`, so the drawer closes as for any close;
- the agent-browser instances, the screencast and requests only the browser could answer are dropped;
- whatever of the browser may still run is stopped: a cloud session that only stopped answering is released, and a Chrome with no window left is quit.

Each session that was on the browser is then sent one message, added to its transcript without starting a turn (`sendMessage` with `shouldQuery: false`, written by `browserLossMessage` in `browser-loss.ts`). It opens with `[SYSTEM] `, so the app hides it from the transcript it shows. A session that is idle reads it with its next turn. One in a turn reads it in that turn: the CLI attaches it after the tool result in flight. It says:

- what was seen and when: the provider ended its session, the process exited, the browser stopped answering and was closed, or no page was left open in it;
- the session's tabs at their last URLs: every page that had something on it if the session was the only one on the browser, otherwise the pages it opened. At most 20 are listed and the rest counted;
- that the pages and the refs from earlier snapshots are gone, and that `browser_open` starts a new browser.

The message lives in the transcript, so it survives the container sleeping or restarting.

## A call that finds the browser gone

A browser call that fails asks `/browser/call-failed` before it answers:

- if the watch is connected, it probes the browser, which starts a check if the browser no longer answers;
- if the watch is not connected (its first connect failed, or a check left the browser open), it starts a check, since nothing else will;
- either way it waits for the check.

A browser that went is closed, and the session told, before the failed call's result reaches the agent.

`browser_open` waits for a check under way before it opens anything, so the page opens in a browser that is there. A viewer that connects, or loses its page, while a check is under way waits for it too, and is told `browser_closed` if the session's browser went.

## Testing

- `browser-watch.test.ts` and `browser-watch.chromium.test.ts` test the watch and its riders, against a fake connection and against a real Chromium that is killed, shuts down, or downloads a file the download watcher hears on the watch's connection.
- `browser-loss-check.test.ts` tests the decision for each kind of browser: reconnect, gone, silence, and a browser replaced meanwhile.
- `browser-loss.test.ts` tests the message, and which tabs are a session's.
- `download-watcher.test.ts` tests the download watcher on a fake link.
- `browser-state.test.ts` and `tools/browser.test.ts` test the check's bookkeeping and the tool layer's wait after a failed call.
- `chrome-provider.session-state.test.ts`, `cloud-browser-provider.test.ts` (`sessionState`) and `browser.host-browser-state.test.ts` cover the host side.
