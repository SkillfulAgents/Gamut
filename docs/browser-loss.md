# A browser that goes away by itself

A cloud browser ends when its provider says so. Browserbase ends a session at the project's timeout (five minutes on the free plan), and Steel at the session's. The container's own Chrome can also crash. Before this was handled, nothing noticed:

- the container kept reporting the browser as active;
- the viewer kept reconnecting to it;
- the agent's next browser call failed with a connection error, and nothing said why.

Chrome on the host is not covered here. The host sees its process exit and posts `/browser/notify-closed`, and a person who closes their own Chrome meant to.

## Noticing

The watch is in `agent-container/src/browser-watch.ts`. While a cloud or container browser is open, the container holds one auxiliary browser-level CDP connection to it. The only other connections are agent-browser's (one per session) and a viewer's screencast (while someone watches).

The watch turns on target discovery, so it keeps the browser's pages (URL, title, order) without asking a browser that may no longer answer. It sends nothing else on the connection, because a command could count as activity to a provider that times out idle sessions. The one exception is a probe after a browser call failed, since a socket can be gone without its close ever arriving.

Anything else that must hear the browser while it is open rides on that connection instead of opening its own. `watch.use(rider)` hands the rider every connection the watch makes. The rider subscribes to the events it needs and sets what it needs, but never closes the connection. The download watcher (`download-watcher.ts`) is one rider: it sets the download behaviour on each connection, and catches up on what it missed after a drop.

When the first connect fails, `ensure()` tries again before browser actions, at most once every 30 s. When the last session leaves, the browser is left running but inactive, and the next session launches it again. The connection stays open until then, so a download under way still lands. No loss is looked for in that state.

When the connection drops, `checkBrowserLoss` in `server.ts` decides what happened:

- **The watch reconnects.** It was the socket, not the browser, and nothing changes.
- **The browser is gone.** For a cloud browser, the provider says its session ended (`POST /api/browser/host-browser-state` on the host, which asks `CloudBrowserProvider.sessionState`). Browserbase reports an ended session's status, and the platform proxy answers 404 for one, which counts as ended too. For the container's Chrome, its local endpoint refuses.
- **Nobody answers for about 22 seconds** (rechecks at 0, 2, 5 and 15 s). The browser is taken as gone.

A page that closed up to two seconds before the drop still counts as open. A browser shutting down closes its pages one by one before its socket goes.

## Closing it, and telling the agent

`browserWentAway` (`server.ts`) closes the browser the way one the user closed is closed (`handleExternalBrowserClose`):

- each viewer is sent `browser_closed` before its socket closes, so it does not reconnect;
- each session's stream gets `browser_active: false`, so the drawer closes as for any close;
- the agent-browser instances, the screencast and requests only the browser could answer are dropped;
- a cloud session that may still run (one that only stopped answering) is released.

The app has no state of its own for this: the user sees the browser close.

Each session that was on the browser is then sent one message, added to its transcript without starting a turn (`sendMessage` with `shouldQuery: false`, written by `browserLossMessage` in `browser-loss.ts`). It opens with `[SYSTEM] `, so the app hides it from the transcript it shows. The agent reads it with its next turn, or with the result of the call that found the browser gone. It says:

- what was seen and when: the provider ended its session, the process exited, or the browser stopped answering and was closed;
- the session's tabs at their last URLs: every page that had something on it if the session was the only one on the browser, otherwise the pages it opened. At most 20 are listed and the rest counted;
- that the pages and the refs from earlier snapshots are gone, and that `browser_open` starts a new browser.

Whether, when and which tabs to open again is the agent's decision. The message lives in the transcript, so it survives the container sleeping or restarting.

## A call that finds the browser gone

A browser call that fails asks `/browser/call-failed` before it answers. That endpoint probes the watch's connection, which starts a check if the browser no longer answers, then waits for any check under way. A browser that went is closed, and the session told, before the failed call's result reaches the agent.

`browser_open` waits for a check under way before it opens anything, so the page opens in a browser that is there.

A viewer that connects, or loses its page, while a check is under way waits for it too, and is told `browser_closed` if the session's browser went.

## Testing

- `browser-watch.test.ts` and `browser-watch.chromium.test.ts` test the watch and its riders, against a fake connection and against a real Chromium that is killed, shuts down, or downloads a file the download watcher hears on the watch's connection.
- `download-watcher.test.ts` tests the download watcher on a fake link.
- `browser-loss.test.ts` tests the message, and which tabs are a session's.
- `browser-state.test.ts` and `tools/browser.test.ts` test the check's bookkeeping and the tool layer's wait after a failed call.
- `cloud-browser-provider.test.ts` (`sessionState`) and `browser.host-browser-state.test.ts` cover the host side.
