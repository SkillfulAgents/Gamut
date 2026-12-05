[TEST_PASS]
[REASON] Opened agent QA-20261205-003445-8dg1, confirmed it was idle, sent "Hello! What is 2+2?", and verified the reply contains 4.
[STEP] Step 1: Navigated to http://localhost:47891 — Gamut home loaded with the sidebar listing QA-20261205-003445-8dg1.
[STEP] Step 2: Clicked QA-20261205-003445-8dg1 in the sidebar — its agent page opened at /agents/qa-20261205-003445-8dg1-0btej9cbcv.
[STEP] Step 3: Checked agent status — the header shows "idle", which satisfies the running-or-idle requirement.
[STEP] Step 4: Typed "Hello! What is 2+2?" in the landing input. Enter only added a newline (the placeholder reads "Press cmd+enter to send"), so I clicked the Send button — the chat opened as "Basic Arithmetic Question Check" with the user message shown.
[STEP] Step 5: Waited for the response — "2 + 2 = 4." appeared in the message list right after sending, so no waiting was needed.
[STEP] Step 6: Verified the assistant reply "2 + 2 = 4." contains "4" and took a screenshot of the chat — passed.
