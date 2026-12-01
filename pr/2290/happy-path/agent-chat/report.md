[TEST_PASS]
[REASON] Sent "Hello! What is 2+2?" to agent QA-20261201-023934-wmg0 and verified the reply contains "4".
[STEP] 1. Navigated to http://localhost:47891 — Gamut home loaded with the sidebar listing QA-20261201-023934-anfz and QA-20261201-023934-wmg0. Screenshot step1-home.png taken.
[STEP] 2. Clicked QA-20261201-023934-wmg0 in the sidebar — agent page loaded at /agents/qa-20261201-023934-wmg0-zgwnaj1sx2 with the message input visible. Screenshot step2-agent-page.png taken.
[STEP] 3. Verified agent status — the header shows "idle" and the sidebar shows "Idle" for this agent, which matches the expected running-or-idle state.
[STEP] 4. Typed "Hello! What is 2+2?" into the landing-page message input and clicked Send — the app navigated to a new session (Basic Arithmetic Greeting Check) and the user message appeared in the chat.
[STEP] 5. Waited for a response — "2 + 2 = 4." appeared in the message list shortly after sending, well within the 3-minute limit. The header returned to "idle" and the session title updated from "New Session".
[STEP] 6. Verified the response mentions "4" — the assistant reply "2 + 2 = 4." is shown. Screenshot step6-response.png taken.
