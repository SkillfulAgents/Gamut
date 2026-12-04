[TEST_PASS]
[REASON] Opened agent QA-20261204-192828-z8ud, confirmed it was idle, sent "Hello! What is 2+2?", and verified the reply contains 4.
[STEP] Step 1, navigated to http://localhost:47891 — the Gamut app loaded with the sidebar listing both QA agents, including QA-20261204-192828-z8ud.
[STEP] Step 2, clicked QA-20261204-192828-z8ud in the sidebar — its agent page opened at /agents/qa-20261204-192828-z8ud-dp4ebyloco. Took a screenshot.
[STEP] Step 3, verified agent status — the status indicator shows "idle", which satisfies the running-or-idle requirement.
[STEP] Step 4, typed "Hello! What is 2+2?" into the message input and clicked Send — the page navigated to a new session titled "Basic Arithmetic Question" and the user message appeared in the chat.
[STEP] Step 5, waited for a response — the activity indicator showed "Working..." briefly, and after about 15 seconds the response had arrived and the indicator had cleared. Well within the 3-minute limit.
[STEP] Step 6, verified the response — the assistant replied "2 + 2 = 4.", which contains "4". Took a screenshot.

No bugs found. The only transient was a partial "2" in the message list while the response was still streaming; it resolved to the full "2 + 2 = 4." without any intervention.
