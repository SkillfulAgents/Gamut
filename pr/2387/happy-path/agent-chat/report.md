[TEST_PASS]
[REASON] Sent "Hello! What is 2+2?" to agent QA-20261204-233502-oel8 in the browser and confirmed the reply contains "4".
[STEP] Navigated to http://localhost:47891 — the Gamut home page loaded with the sidebar listing both agents, no errors.
[STEP] Clicked the QA-20261204-233502-oel8 agent in the sidebar — its agent page opened at /agents/qa-20261204-233502-oel8-hlnh2xqmpp.
[STEP] Checked the agent status — it shows "idle", which satisfies the running-or-idle precondition.
[STEP] Typed "Hello! What is 2+2?" in the message box and clicked Send — a new session opened and the message appeared in the chat.
[STEP] Waited for a response — the reply "2 + 2 = 4." appeared right away, so no wait was needed (the 3-minute limit was not reached).
[STEP] Verified the response mentions "4" and took a screenshot of the chat — the reply "2 + 2 = 4." is visible under the user message.
