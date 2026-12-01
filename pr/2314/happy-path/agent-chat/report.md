[TEST_PASS]
[REASON] Opened agent QA-20261201-221002-1y2x in the Gamut UI, sent "Hello! What is 2+2?", and confirmed the reply contains "4".
[STEP] 1. Navigated to http://localhost:47891 — the Gamut home page loaded with the sidebar listing QA-20261201-221003-8okh and QA-20261201-221002-1y2x (both idle). Screenshot taken.
[STEP] 2. Clicked the QA-20261201-221002-1y2x agent in the sidebar — the agent page opened at /agents/qa-20261201-221002-1y2x-g8mfpe1rrk. Screenshot taken.
[STEP] 3. Verified status — the header shows "idle" next to a Stop Agent button, which meets the running-or-idle requirement.
[STEP] 4. Typed "Hello! What is 2+2?" in the message input and clicked Send — the app navigated to a new session (/sessions/7474a050-...) and the user message appeared in the chat.
[STEP] 5. Waited for the response — the assistant reply "2 + 2 = 4." was already present in the message list on the first check after sending, so no wait was needed.
[STEP] 6. Verified the response mentions "4" — it reads "2 + 2 = 4.", so the check passes. Screenshot taken (step6-response-verified.png).
