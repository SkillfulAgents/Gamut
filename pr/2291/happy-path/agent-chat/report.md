[TEST_PASS]
[REASON] Opened agent QA-20261201-022706-aupp, confirmed it was idle, sent "Hello! What is 2+2?", and verified the reply contains 4.
[STEP] Step 1: Navigated to http://localhost:47891 — the Gamut home page loaded with the sidebar listing QA-20261201-022707-1a9k and QA-20261201-022706-aupp.
[STEP] Step 2: Clicked QA-20261201-022706-aupp in the sidebar — its agent page opened at /agents/qa-20261201-022706-aupp-0oa7eot40u with the message input visible.
[STEP] Step 3: Verified status — the header status indicator reads "idle" and the sidebar shows "idle", so the "running or idle" check passes.
[STEP] Step 4: Typed "Hello! What is 2+2?" into the message input and clicked Send — the page navigated to a new session ("Basic Arithmetic Question Check") and the user message appeared in the chat.
[STEP] Step 5: Waited for a response — the assistant reply "2 + 2 = 4." was already present in the message list on the first check after sending, so no wait was needed and the agent returned to idle.
[STEP] Step 6: Verified the response mentions "4" — the reply reads "2 + 2 = 4.", and I took a screenshot of the chat showing the question and answer.
