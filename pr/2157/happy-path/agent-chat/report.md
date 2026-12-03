[TEST_PASS]
[REASON] Opened agent QA-20261202-024213-33ch, confirmed it was idle, sent "Hello! What is 2+2?", and got a response containing 4.
[STEP] Navigated to http://localhost:47891 — the Gamut app loaded with the sidebar listing both QA-20261202-024214-49id and QA-20261202-024213-33ch.
[STEP] Clicked the QA-20261202-024213-33ch agent in the sidebar — the URL changed to /agents/qa-20261202-024213-33ch-rdbcmaaaba and the agent page opened.
[STEP] Checked agent status — the header status indicator reads "idle" and the sidebar also shows "Idle".
[STEP] Typed "Hello! What is 2+2?" into the message input and clicked the send button — a new session opened and the message appeared in the message list.
[STEP] Waited for a response — none was needed beyond the first check; "Hi! 2 + 2 = 4." was already in the message list right after sending, well inside the 3-minute window.
[STEP] Verified the response mentions "4" and took a screenshot — the response "Hi! 2 + 2 = 4." is visible under the user message, and the sidebar shows the new session with the agent back in "Last active less than a minute ago".
