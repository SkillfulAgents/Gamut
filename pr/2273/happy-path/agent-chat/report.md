[TEST_PASS]
[REASON] Opened agent QA-20261130-235617-05h6, confirmed it was idle, sent "Hello! What is 2+2?", and verified the reply contains "4".
[STEP] Navigated to http://localhost:47891 — the Gamut home page loaded with QA-20261130-235617-05h6 listed under "Your Agents" in the sidebar. Screenshot taken.
[STEP] Clicked QA-20261130-235617-05h6 in the sidebar — the agent page opened at /agents/qa-20261130-235617-05h6-htr0icjx4h. Screenshot taken.
[STEP] Verified agent status — the header and the sidebar both show "idle", which meets the running-or-idle requirement.
[STEP] Typed "Hello! What is 2+2?" into the composer and clicked Send — the page navigated to a new session, and the user message appeared in the chat. Screenshot taken.
[STEP] Waited for a response — none was needed. "2 + 2 = 4." was already in the message list when the page was checked right after sending.
[STEP] Verified the response mentions "4" — the assistant replied "2 + 2 = 4.", which passes. The screenshot taken after sending shows this reply on screen.
