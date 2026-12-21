# Pointing on a dashboard

What the app draws at the elements of a dashboard: the agent where it is working, its outline on
what it changed, the pins of a Viewer's change requests, and teammates' cursors. All of it is
placed by anchors.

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
| `pointer` | page → app | The anchor under the person's own pointer and the page's URL, at most five a second, or `at: null` when it left. Only after the host-features message says `pointer: true` |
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

A locate reply that has the same route and the same boxes as the one before changes nothing
in the app (`useDashboardAnchorBoxes` keeps its state), so a page that reports layout changes
ten times a second re-renders the overlay only when something it draws moved.

A selector survives restyling and new data. It does not survive the markup being rebuilt: then
the element is not found and nothing is drawn, though the row is still returned by the API.

## One table

`dashboard_work` holds every piece of work pinned to a dashboard element. The list, comments'
places and marks are in `src/shared/lib/dashboard-work/service.ts` and
`src/api/routes/dashboard-work.ts` (`GET …/dashboards/:slug/work`, `POST …/work/seen`).

| `kind` | Made by | Starts as | Holds |
|---|---|---|---|
| `comment` | A User or Owner, with the session their comment starts | `approved` | Only the anchor and the session: the words are the session's first message |
| `mark` | The agent, in a session with no row on that dashboard (work started from chat, or a second dashboard changed in the same conversation) | `approved` | Only the agent's mark |
| `request` | A Viewer (cannot instruct the agent) | `pending` | Their words and the anchor: see [A Viewer's change request](#a-viewers-change-request) |

A session has at most one row per dashboard (the unique index is agent, session, dashboard).

`approved` means the agent is at work in `session_id`. A row becomes `done` when that session is
no longer active: the host closes it when the turn ends (`session_idle` / `session_error`, in
`host/local-host-port.ts`), and a dashboard's read closes any the host missed (a restart, or a
turn that ended before the row was written). A closed row leaves the list 24 hours after
`closed_at`; on the dashboard, finished work leaves much sooner (see below). Rows go with their session and their agent.

The list read checks for approved work before loading live sessions. Active session IDs share
one JSON bind parameter so a large set stays within the D1 statement limit.

## Who sees it, and what is stored

Anyone with a role on the agent sees the agent and its marks (`AgentRead`, so a Viewer too). A
comment's place is written with the session the comment starts, so by a User or an Owner.

An anchor comes from a browser, is stored, and is then located in the page of everyone who
opens the dashboard. So the schema takes a selector only in the shapes the inspector writes
(`body`, `#id`, `[data-testid="…"]`, then `tag:nth-child(n)` steps) and a route only as a path
in printable ASCII. An anchor keeps 40 characters of the element's text (cut where the anchor is
made, with an ellipsis). The app makes an anchor through the same schema (`anchorAt`), so an
element it cannot name gets none.

A route is the dashboard's own, never the frame's whole path: what comes before the dashboard's
mount can be one viewer's credential for the frame, and a stored route is shown to everyone on
the agent and written to the agent. `dashboardRoute` finds the mount in the URL itself, by the
marker the runtime uses, and answers `/` when there is none. It never uses the mount the page
reports: a page can report anything. The schema also refuses a route that begins with `/api/d/`.

A comment's place travels with the comment: comment mode sends the anchor as `dashboardComment`
in the body of `POST /:id/sessions`, and the row is written where the session is created, in
the caller's name. There is no separate call, so there is no session to check ownership of, and
a place that cannot be stored never fails the comment (`dashboardCommentSent`).

Rows go with what they hang on: deleting a session, a dashboard (`DELETE /:id/artifacts/:slug`)
or the agent deletes its rows. A dashboard the agent removes by deleting its files keeps its
rows until they age out of the list.

The agent at its work and its marks show in every install, for the desktop app's one person too.

## The agent's mark

Nothing maps a file edit to a place on the page, so the agent says what it changed:
`mark_dashboard_change(dashboard, selector, note)` in the agent container
(`agent-container/src/tools/mark-dashboard-change.ts`) posts the container's
`dashboard-change-marked` event (`routes/agent-bootstrap.ts`), and the host stores the mark on
the calling session's row on that dashboard. A message that starts work from the dashboard gives
the agent the element's selector and asks it to call the tool (`mark-instruction.ts`). The system
prompt's dashboards section asks for the mark after any change to an existing dashboard, so work
asked for in plain chat is marked too.

A mark says "this changed", so the page has to show the change. A dashboard is served by its own
running server, which is not told that a file changed, and an agent that edits and marks without
`start_dashboard` leaves an outline on a page that still shows the old version. So the message and
the prompt ask for the restart before the mark, and the tool refuses a mark, once, while files of
the dashboard are newer than its server's last start (`DashboardManager.editedSinceStart`). A mark
after a restart is always taken: a dashboard may write files of its own.

The session id in the event is the container's word, so the host takes a mark only for a session
that is at work now (409 otherwise): a made-up id adds no row, and a closed row of another
session is not reopened. A conversation that changes a second dashboard gets a row there too,
and the row it already had stays where it was made. A mark that names a slug wrongly
leaves a row no dashboard reads, which ages out with the rest. The tool refuses a selector that
is the whole page (`html`, `body`, `:root`).

## What stays on the dashboard, and for how long

Work in progress stays: the agent at its element (the element is outlined while it works), and
a mark made by a turn that is still running. Finished work is a notice: its outline is shown for
4 seconds, fades, and is not shown to that person again, on any device.

The 4 seconds belong to work that is drawn on a loaded page and that nobody is reading
(`use-seen-dashboard-work.ts`). They do not run while the frame is loading or refreshing, while
nothing finished is on screen (its element is on another page of the dashboard, scrolled out of
the frame, or not found), or while the person reads it: a change's card open, or the pointer on
a finished outline's tag. The fade is switched by the same condition as the time, and each time
the time starts (again, or because another finished piece came onto the screen) every fade in
progress starts over on the elements as they are, so the fade and the removal end together and
an open card stays open. They run whether or not the tab is in front. A change's card is a Radix
popover whose trigger is the outline's tag, rendered inside the layer and kept within the frame.
Radix closes it on Escape or a press outside it in the app; a press inside the dashboard is
another document's, so the page reports it (`pointer-down`) and the card closes on that too.
Leaving the window does not close it. Which change's card is open is kept by the layer, so it
survives the frame's refresh when the turn ends.

How far a person has seen is kept per account in `dashboard_work_seen` (one row per person per
dashboard: `seen_through`). The list carries it (`seenThrough`), the app hides finished rows at or
before it, and after showing newer ones it reports the latest one it drew with
`POST …/work/seen`. It only moves forward and never past the server's now. It is one mark,
not a list: finished work that ended before something the person was shown counts as seen even if
it was never drawn for them (its element was not found, or the agent is hidden with the header's
switch).

When the agent marks a change, and when that work ends, an open dashboard refreshes its frame as
the header's Refresh button does, so the page shows the change (`changeSignal`, counted from this
view's own first read of the list). A reload loses what the person had done inside the page
(scroll position, a filter).

While a dashboard is captured for a comment's screenshot the layer is hidden, so the capture is
the dashboard alone.

## Teammates' cursors

Everyone with a role on the agent, including Viewers, can share a pointer on an open dashboard.
The arrow follows a named element and a point inside its box, so it points at the same content
when the page reflows. A held press adds a "look here" ring and still ends in a click.

| Step | Where |
|---|---|
| Find the innermost element under the pointer that can be named | `src/api/dashboard-inspector.ts` |
| Validate the anchor and send the latest move at most five times a second | `cursors/use-dashboard-pointer-sender.ts` |
| Connect to `/api/agents/:id/dashboards/:slug/cursors` over WebSocket | `cursors/use-dashboard-cursor-connection.ts` |
| Check access and publish reports on the agent and dashboard's AppState topic | `src/main/dashboard-cursor-socket.ts`, `src/cf/lib/dashboard-cursors.ts`, `dashboard-pointer/pointer-feed.ts` |
| Keep one arrow per person and batch changes for each receiving connection | `dashboard-pointer/pointer-batch.ts` |
| Update the roster and draw arrows over the frame | `cursors/cursor-roster.ts`, `cursors/dashboard-cursor-overlay.tsx` |

**When to connect.** A visible signed-in tab on a shared agent observes the header's existing
presence query and selects one answer from it: is a different account on this same dashboard.
Another tab of your own is insufficient. Pointer capture starts after the server sends `ready`.
Leaving or hiding the dashboard closes the socket. A silent departure can lag through the 75 s
presence expiry and the next 60 s poll. Movement never writes presence or invalidates the header.
While it is wanted the browser keeps trying: after a drop it waits 1 s, doubling to at most 30 s,
so cursors come back after a deploy. If a proxy blocks the upgrade, only cursors are unavailable.
The Desktop cloud workspace uses its existing WebSocket proxy.

**One rule per concern.** A position is disposable: only the latest matters. So nothing is
acknowledged, retried or stored, in either direction.

| Concern | Rule |
|---|---|
| Sending | The browser sends the latest position at most five times a second, a look at most once a second and "left" once. The server publishes a connection's reports in the order they came |
| Rate limit | 4 KiB a report and 150 reports per connection in a 10 s window, counted in memory. Past it a report is dropped without a reply. "Left" is always taken |
| Receiving | Each connection is sent the latest position per person, the first change at once and then at most every 200 ms |
| Who is shown | One arrow per person, at the tab that last said where their pointer is, for at most eight people. Nobody is sent their own arrow. Once full, active arrows stay; a new mover replaces one idle for 10 s; a look replaces even an active one |
| Resting pointers | The sender's connection remembers its last position. It says it again to each newcomer and every 15 s. A receiver forgets a cursor after 50 s of silence |
| Slow or gone browsers | The server pings every 15 s and closes a connection with no pong for 30 s. The browser closes one with no ping for 40 s |
| Access | Checked at the upgrade, on a membership notice and every 60 s. A revocation notice closes at once. The browser asks again after any close but a refused frame (4400): a session that ran out closes like lost access, and the next attempt may carry a new one |

**Access.** The upgrade bypasses Hono, so `admitCursors` applies the `AgentRead` rule itself: a
session, then a role on the agent or a workspace admin. The same function runs again on a
membership notice and every 60 s (`ACCESS_RECHECK_MS`, the notifications feed's period), so a
missed notice, a sign-out, an expired session or a demoted admin ends sharing within a minute.
It also checks the `Origin`: every workspace is on one site, so a SameSite cookie is sent with an
upgrade from another workspace's page, and only the origin tells them apart. Desktop's proxy
sends a bearer and no origin; a cookie with no origin is refused. The server assigns the
connection's identity, name and color. The connection owns its subscriptions and timers.

**Reports.** The renderer and the server validate a selector and route with the same restricted
anchor schema. The route is `dashboardRoute`'s, which is never more of the frame's path than the
dashboard's own route.

**Delivery.** AppState distributes each publication to every connection on the dashboard, and
each connection keeps only what its browser will be sent (`PointerBatch`). A tab's "left" ends
only the arrow that tab placed. When a person's pointer moves to another tab of theirs, the
earlier tab stops saying its position again. Closing a connection clears its arrow. Reconnecting
starts with an empty roster. A pointer that was already still when capture started appears on
its next move.

**Known limits.** The rate limit is per connection, so a member who opens many connections has
that allowance on each. A receiver that stops reading is closed by its missing pongs, not by
queued bytes, which Workers do not report. Revoked access can last up to 60 s when the notice is
lost. An anchor's route is the dashboard's own path with its query string and hash, so what a
dashboard keeps in its URL (a filter, a search) reaches everyone connected while the pointer
moves; dropping it would draw arrows across differently filtered views. A connection's
publications go out one after another with no bound on the queue, so a slow AppState on
Cloudflare delays positions and does not drop them; that and the cost of a publication there have
not been measured on a deployed Worker.

What is drawn, and for how long: the arrow glides to each new position over one report interval (200 ms); the person's
first name is up for 3 seconds from when the arrow is drawn for an arrival (a first position, a
move after being idle, a "look here", or coming into view), and while your pointer rests on the
arrow; an arrow that has not moved for 10 s is faded; one pointing outside your view is a chip at
the top or bottom edge that scrolls there; one arrow per person, for up to eight people. The name's
seconds are a CSS animation on the label, so they start when it is drawn and cannot run out on a
page still loading. Nothing is drawn while the frame loads, and the layer is new for each
document.

The layer (`.dashboard-cursor-layer`) sits one step under the pointing layer, so an arrow passes
behind a card or the agent, and takes no pointer events but for its edge chips. It is hidden
during a comment's screenshot, as the pointing layer is. The header's eye menu has a switch that
hides teammates' cursors for this person in this browser; theirs is still sent. Below 1024 px
of window width the switch is in the header's menu with the other buttons, not under the eye.

Analytics: `dashboard_look_here_sent`, `dashboard_teammate_cursor_followed` (an edge chip),
`dashboard_teammate_cursors_toggled`. No event per movement.

## Telling people

- Open dashboards refetch on `dashboard_work_changed`, a hint on the agent's channel of the
  global feed.

## A Viewer's change request

Someone who cannot instruct the agent (a Viewer) points at an element and writes what should
change. The request waits, as a pin on that element, until the agent's Owner approves or
declines it; nothing reaches the agent before that. It is a `dashboard_work` row of kind
`request`, in `dashboard-work/requests.ts` and `src/api/routes/dashboard-requests.ts`
(`POST …/dashboards/:slug/requests`, `…/requests/:id/decision`, `…/requests/:id/withdraw`).
Requests need sign-in and a Viewer, so they exist only in multi-user installs.

| | Viewer | User | Owner, instance admin |
|---|---|---|---|
| `POST …/requests` | Raises a request that waits | No (403): they comment instead | Same as User |
| Decide a request | No | No | Yes (`AgentAdmin()`) |
| Withdraw | Their own, while it waits | | |
| See a declined request | Only their own | No | Yes |

The decision is one conditional update (`status = 'pending'` in the `WHERE`); its change count
picks the winner, and only the winner starts the session, through the same function as
`POST /:id/sessions`, in the approver's name. The Viewer's words arrive as a quotation
(`request-message.ts`). If the session cannot be started the request goes back to `pending`. An
approval cut off before its session existed (the server stopped) is returned to `pending` by
the next read of the list, once it is older than the startup grace period.

A request's anchor comes from the Viewer's browser. The Owner's card shows its text and, when
the request is not on the dashboard's first page, its route ("page `/reports/emea`", on one line
and in full on hover); it never shows the selector. The anchor's strict shapes matter most
here: the selector and the route both reach the agent in backticks, labelled as data. Shape
rules out prose, not words joined by `_` or `-` inside a name, so a request's route is also
held to 200 characters (`DASHBOARD_REQUEST_ROUTE_MAX`, in the body schema of `POST …/requests`;
the anchor schema every kind of work shares keeps its own limit). The card and the agent are
both given exactly the text the anchor keeps. The composer makes the anchor before anyone
types, so an element it cannot name is refused at the click.

One person may have 10 requests waiting on an agent at a time
(`DASHBOARD_REQUESTS_WAITING_MAX_PER_PERSON`); the next is refused with 429 until one is decided
or withdrawn. The count is part of the insert, so requests sent at once cannot pass it together.
A withdrawn request's notification rows are deleted with it
(`deleteDashboardRequestNotifications`), so the limit also bounds how many of one person's
undecided requests sit in an Owner's inbox. It does not bound how often the Owner is told:
raising and withdrawing in a loop still shows a notice each time.

A request is from someone on the agent. When a member is removed or leaves, what they still had
waiting stays, listed as waiting, until an Owner tries to decide it: the decision (approve or
decline alike) finds the requester has no role, withdraws what they had waiting on the agent,
and answers 409. Work already approved goes on.

### Pins and cards

A waiting request's pin stays on the dashboard, and the agent stands beside the pin of the
request it is working on. A done request's pin is finished work: it is shown for 4 seconds and
fades like the outline, and a done request's card on screen holds those seconds as an open
change's card does. A declined request stays for its requester and the Owner for the day the
list keeps it.

A request's card is a popover like a change's, with its pin as the trigger. A request whose card
is open (a notification's "Open" lands on one) always shows that card: with no pin to sit
beside, it is docked at the frame's top right with a line saying why ("On another page of this
dashboard", "Not in view right now"), and moves beside the pin once the element is in view. A
request opened from its notification stays listed while its card is open. Which request's card
is open is kept above the layer, so it survives the frame's refresh when the turn ends. An
action's refusal ("already decided") is shown on the card of the request it was for, and is not
also a toast.

The URL names a request (`?request=<id>`) only until its card is closed: closing drops it with
a `replace`, so a second notification about the same request opens it again and a reload does
not reopen a closed card. A notification can outlive its request (withdrawn, deleted with its
session, or closed more than 24 hours ago). When the list this view read itself has no such
request, with no newer read on its way, the app says "This request is no longer on the
dashboard" once and drops it from the URL.

The layer is hidden while a dashboard is captured for a comment, so a Viewer's words cannot
reach the agent in a screenshot before the Owner approves.

### Notifications

- The notification type `dashboard_request` (raised → the Owners who have joined; approved,
  declined, done → the requester) is a targeted row that opens the dashboard at the request
  (`?request=<id>`). Its `session_id` is the working session, or empty when there is none.
  It is not pushed to phones and does not count toward the unread badge. The rows about a
  request go when it is withdrawn, by its requester or because they lost their role.
- When the work ends the requester is told it is "finished" only if the agent marked a change
  and the turn did not fail. A turn also ends on an error, a stop, or a question; then the
  notification says the agent stopped working on the request. A later turn that marks another
  change reopens the row and, when it ends, tells the requester again. The card and the pin's
  badge follow the same rule: "Done" with a check only when a change was marked, otherwise
  "Ended with no change marked".
- These requests are not in the pending-requests store: that one models the agent blocked on a
  person, and lives with a running session.
