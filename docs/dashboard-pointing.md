# Pointing on a dashboard

What the app draws at the elements of a dashboard: the agent where it is working, its outline on
what it changed, the pins of change requests, and teammates' cursors. All of it is placed by
anchors.

## Anchors

The app cannot read a dashboard's page: in the desktop app the frame is another origin. Everything
drawn at an element goes through the script the API injects into every dashboard document
(`src/api/dashboard-inspector.ts`; protocol in `src/shared/lib/dashboard-inspect-schema.ts`).

An **anchor** is an element plus a point inside its box, as two fractions: `{ selector, fx, fy }`,
kept with the dashboard's own `route`. A point of the screen would not do: two windows differ in
size and the page reflows.

| Message | Direction | For |
|---|---|---|
| `selector` on a described element | page → app | A name that finds the element again: from the nearest ancestor with a plain, unique `id` or `data-testid` (or `body`), down `:nth-child` steps |
| `locate` request / result | app → page → app | Where a list of anchors are now: a box and `inView` per anchor found, and the page's URL |
| `layout-changed` | page → app | Scroll, resize or DOM change, at most ten a second, and only after the app's host-features message says `anchors: true` |
| `pointer-down` | page → app | Someone pressed inside the page; says nothing about where. Same condition. A card the app has open over the dashboard closes on it |
| `pointer` | page → app | The anchor under the person's own pointer and the page's URL, at most ten a second, or `at: null` when it left. Only after the host-features message says `pointer: true` |
| `look` | page → app | A primary press held still for 400 ms (not in a text field): a "look here". The click that ends the press is still the page's. Same condition |
| `scroll-to` | app → page | Bring the element a selector names into view. Nothing is answered |

Every message is a Zod schema and is validated on receipt. The page answers only its trusted
parent, as before. The app says `anchors: true` only while it has something to draw, and
`pointer: true` only while cursors are shared, so a page nobody draws on observes nothing and a
page of an agent nobody else is on is never asked where the pointer is.

The overlay (`src/renderer/components/dashboards/pointing/`) is the app's own, laid over the
frame with `pointer-events: none`; only its own buttons and cards take the pointer. An anchor
that is scrolled out of view, on another route, or no longer found is not drawn. The agent's
mark is the exception: it is drawn wherever its selector resolves.

A selector survives restyling and new data. It does not survive the markup being rebuilt: then
the element is not found and nothing is drawn, though the row is still returned by the API.

## One table

`dashboard_requests` holds every piece of work pinned to a dashboard element. The service is
`src/shared/lib/dashboard-requests/service.ts`; the routes are `src/api/routes/dashboard-requests.ts`.

| `kind` | Made by | Starts as | Holds |
|---|---|---|---|
| `request` | A Viewer (cannot instruct the agent) | `pending` | Their words and the anchor. Nothing reaches the agent until the Owner approves |
| `comment` | A User or Owner, after comment mode sent their comment as it always has | `approved` | Only the anchor and the session: the words are the session's first message |
| `mark` | The agent, in a session with no row (work started from chat) | `approved` | Only the agent's mark |

`approved` means the agent is at work in `session_id`. A row becomes `done` when that session is
no longer active: the host closes it when the turn ends (`session_idle` / `session_error`, in
`host/local-host-port.ts`), and a dashboard's read closes any the host missed (a restart, or a
turn that ended before the row was written). A closed row leaves the list 24 hours after
`closed_at`; on the dashboard, finished work leaves much sooner (see below). Rows go with their session and their agent.

The request list checks for approved work before loading live sessions or attempting recovery.
An approval without a session uses the existing startup grace period. Active session IDs share
one JSON bind parameter so a large set stays within the D1 statement limit.

## Who may do what

| | Viewer | User | Owner, instance admin |
|---|---|---|---|
| See pins, the agent and its marks | Yes | Yes | Yes |
| `POST …/requests` | Raises a request that waits | Records where their comment points | Same as User |
| Decide a request | No | No | Yes (`AgentAdmin()`) |
| Withdraw | Their own, while it waits | | |
| See a declined request | Only their own | No | Yes |

The decision is one conditional update (`status = 'pending'` in the `WHERE`); its change count
picks the winner, and only the winner starts the session, through the same function as
`POST /:id/sessions`, in the approver's name. The Viewer's words arrive as a quotation
(`request-message.ts`). If the session cannot be started the request goes back to `pending`.

The anchor also comes from the Viewer's browser, and the Owner's card shows only its text. So
the schema takes a selector only in the shapes the inspector writes (`body`, `#id`,
`[data-testid="…"]`, then `tag:nth-child(n)` steps) and a route only as a path in printable
ASCII; both reach the agent in backticks, labelled as data. Shape rules out prose, not words
joined by `_` or `-` inside a name. The agent is given no more of the element's text than the
card shows (40 characters). The app checks an anchor with the same schema before anyone types,
so an element it cannot name is refused at the click. The element's tag is free text from the
page: it is stored as a record and given to neither the agent nor a card.

One person may have 10 requests waiting on an agent at a time
(`DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON`); the next is refused with 429 until one is decided
or withdrawn. The count is part of the insert, so requests sent at once cannot pass it together.

A comment's pin goes on the session the caller started by sending it: with sign-in, pinning a
session someone else started answers 404, as a missing session does.

A request is from someone on the agent. When a member is removed or leaves, what they still had
waiting is withdrawn (`memberLeftAgent`), and deciding a request whose requester has no role
closes it with 409 instead. Work already approved goes on.

Rows go with what they hang on: deleting a session, a dashboard (`DELETE /:id/artifacts/:slug`)
or the agent deletes its rows. A dashboard the agent removes by deleting its files keeps its
rows until they age out of the list.

Requests need sign-in and a Viewer, so they exist only in multi-user installs. The agent at its
work and its marks also show for the desktop app's one person.

## The agent's mark

Nothing maps a file edit to a place on the page, so the agent says what it changed:
`mark_dashboard_change(dashboard, selector, note)` in the agent container
(`agent-container/src/tools/mark-dashboard-change.ts`) posts the container's
`dashboard-change-marked` event (`routes/agent-bootstrap.ts`), and the host stores the mark on
the calling session's row. The comment and request messages give the agent the element's
selector and ask it to call the tool. The system prompt's dashboards section asks for the mark
after any change to an existing dashboard, so work asked for in plain chat is marked too.

The session id in the event is the container's word, so the host takes a mark only for a session
that is at work now (409 otherwise): a made-up id adds no row, and a closed row of another
session is not reopened. A row that began as a mark follows the agent: marking another dashboard
moves it there, so a wrong slug on the first call is put right by the next. The dashboard it left is told to read again. A comment's or
request's row stays on its dashboard (409 for a mark elsewhere). The tool refuses a selector that is the whole page (`html`, `body`,
`:root`).

## What stays on the dashboard, and for how long

Work in progress stays: a waiting request's pin, the agent at its element (the element is outlined
while it works), and a mark made by a turn that is still running. Finished work is a notice: its
outline and a done request's pin are shown for 4 seconds, fade, and are not shown to that person
again, on any device.

The 4 seconds belong to work that is drawn on a loaded page and that nobody is reading
(`use-seen-dashboard-work.ts`). They do not run while the frame is loading or refreshing, while
nothing finished is on screen (its element is on another page of the dashboard, scrolled out of
the frame, or not found), or while the person reads it: a change's card open, the pointer on a
finished outline's tag, or a done request's card on screen. The fade is switched by the same
condition as the time, and each time the time starts (again, or because another finished piece
came onto the screen) every fade in progress starts over on the elements as they are, so the
fade and the removal end together and an open card stays open. They run whether or not the tab
is in front. A card over the dashboard (a change's, a request's) closes on Escape or a press
anywhere outside it, in the app or inside the dashboard, which the page reports (`pointer-down`).
Leaving the window does not close it. Which change's card is open is kept by the layer, so it
survives the frame's refresh when the turn ends.

How far a person has seen is kept per account in `dashboard_work_seen` (one row per person per
dashboard: `seen_through`). The list carries it (`seenThrough`), the app hides finished rows at or
before it, and after showing newer ones it reports the latest one it drew with
`POST …/requests/seen`. It only moves forward and never past the server's now. It is one mark,
not a list: finished work that ended before something the person was shown counts as seen even if
it was never drawn for them (its element was not found, or the agent is hidden with the header's
switch). A request opened from its notification stays while its card is open. A declined request
stays for its requester and the Owner for the day the list keeps it.

When the agent marks a change, and when that work ends, an open dashboard refreshes its frame as
the header's Refresh button does, so the page shows the change (`changeSignal`, counted from this
view's own first read of the list). A reload loses what the person had done inside the page
(scroll position, a filter).

## Teammates' cursors

Everyone with a role on the agent, Viewers included, sees where the others point on a dashboard
they have open: an arrow in each person's color, and a ring for a "look here". A cursor is live
data: nothing is stored, nothing is replayed.

| Step | Where |
|---|---|
| The page says what is under the pointer (`pointer`, `look`) | `src/api/dashboard-inspector.ts` |
| The app checks the anchor and posts it, at most ten a second, the latest winning | `cursors/use-dashboard-pointer-sender.ts` → `POST /api/agents/:id/dashboards/:slug/pointer` |
| The server adds who it is from (the session, never the body) and publishes it | `routes/dashboard-pointer.ts`, an AppState topic per agent and dashboard (`dashboard-pointer/pointer-feed.ts`) |
| Each eligible visible tab follows the topic | `GET …/dashboards/:slug/live` (SSE) → `cursors/use-dashboard-pointer-stream.ts` |
| The roster of cursors, folded from the events | `cursors/cursor-roster.ts` (pure) |
| The arrows, drawn where the page says each anchor is now | `cursors/dashboard-cursor-overlay.tsx` |

Rules that are easy to break:

- **A report is an anchor in a change request's shapes** (`dashboardPointerAnchorSchema`): a
  selector only as the inspector writes one, a route only as a path. Every member's browser posts
  them and every other member's browser hands the selector to its dashboard page. The app checks
  the page's word with the same schema before it posts.
- **The innermost element.** A position is anchored to the innermost element under the pointer
  that can be named, so it stays on the same content where the page is laid out differently.
- **The page is left as it was.** Watching the pointer changes nothing the page does: a held
  press still ends in its click.
- **A keepalive, not presence, ends a cursor.** A resting pointer repeats its position every 20 s;
  a receiver forgets a cursor after 50 s of silence. The topic retains nothing, so this is also
  how someone who opens the dashboard later learns of a resting cursor. "Left" is said when the
  pointer leaves the page, the tab is hidden, the frame loads another document or the view goes;
  the page cannot say it for a document that is gone, so the app does.
- **Limits.** 150 reports per person per agent per 10 s (an AppState fixed window; 429 past it;
  per agent because a slug is the caller's word), a 4 KB body, and a slow stream client is sent
  the newest position per cursor, never a backlog. The app sends a position at most ten times a
  second and a "look here" at most once a second, whatever the page says, and after a refused
  report sends nothing but "left" for 5 s (or the `Retry-After`, up to a minute). A receiver keeps at most 3 cursors per
  person (tabs), and starts from nothing each time its stream opens.
- **When presence is ahead of the stream, a tab sends slowly.** Until a tab has heard another tab on the dashboard (within 50 s),
  its moving pointer is posted every 5 s, not ten times a second. So that tabs can hear each
  other, one with no pointer on the dashboard repeats "no cursor" every 20 s, and each time a
  tab's stream opens it says where it is with `hello: true`, which every other tab answers with
  what it last said (at most once a second: a teammate's browser decides how often it says hello).
- **Sharing starts with another person.** A visible signed-in tab on a shared agent observes
  the header's existing presence query. A different user must be on this same agent and dashboard.
  Another tab of your own is insufficient. Solo browsing has no pointer capture, posts or cursor
  stream. Stopping may send one final clear. After a silent disconnect the roster can lag by a
  75 s expiry plus a 60 s poll. Movement never writes presence or invalidates the header.
- **Access can change while listening.** Each stream follows the viewer's membership hints
  before checking their current account and role. Revocation ends the stream. Other changes
  on this agent and the 60 s fallback trigger one indexed check. The stream drops movement
  during that check and closes on failure. A missed hint leaves a window until the next check.
- **Repeated exits** coalesce within 250 ms. Page exit still clears immediately. Tabs share
  the server allowance, so several moving at once can still receive a 429.
- **Outside sign-in** there is nobody to show a cursor to: a report is accepted and dropped, and
  the stream answers 204. The desktop app has accounts only on a cloud workspace; two people's
  cursors there are checked by `e2e/live/cloud-electron/` (C7 to C9).

What is drawn, and for how long: the arrow glides to each new position (120 ms); the person's
first name is up for 3 seconds from when the arrow is drawn for an arrival (a first position, a
move after being idle, a "look here", or coming into view), and while your pointer rests on the
arrow; an arrow that has not moved for 10 s is faded; one pointing outside your view is a chip at
the top or bottom edge that scrolls there; at most 8 arrows, the most recently moved. The name's
seconds are a CSS animation on the label, so they start when it is drawn and cannot run out on a
page still loading. Nothing is drawn while the frame loads, and the layer is new for each
document.

The layer (`.dashboard-cursor-layer`) sits one step under the pointing layer, so an arrow passes
behind a card or the agent, and takes no pointer events but for its edge chips. It is hidden
during a comment's screenshot, as the pointing layer is. The header's eye menu has a switch that
hides teammates' cursors for this person in this browser; theirs is still sent.

Analytics: `dashboard_look_here_sent`, `dashboard_teammate_cursor_followed` (an edge chip),
`dashboard_teammate_cursors_toggled`. No event per movement.

## Telling people

- Open dashboards refetch on `dashboard_requests_changed`, a hint on the agent's channel of the
  global feed.
- The notification type `dashboard_request` (raised → the Owners who have joined; approved,
  declined, done → the requester) is a targeted row that opens the dashboard at the request
  (`?request=<id>`). Its `session_id` is the working session, or empty when there is none.
  It is not pushed to phones and does not count toward the unread badge.
- When the work ends the requester is told it is "finished" only if the agent marked a change
  and the turn did not fail. A turn also ends on an error, a stop, or a question; then the
  notification says the agent stopped working on the request. A later turn that marks another
  change reopens the row and, when it ends, tells the requester again. The card and the pin's
  badge follow the same rule: "Done" with a check only when a change was marked, otherwise
  "Ended with no change marked".
- These requests are not in the pending-requests store: that one models the agent blocked on a
  person, and lives with a running session.
