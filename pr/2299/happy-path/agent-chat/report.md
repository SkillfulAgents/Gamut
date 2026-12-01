[TEST_PASS]
[REASON] Opened agent QA-20261201-175819-8lzd, confirmed it was idle, sent "Hello! What is 2+2?", and verified the reply contains 4.
[STEP] Step 1: Navigated to http://localhost:47891 — Gamut home loaded with the sidebar listing QA-20261201-175820-ulhk and QA-20261201-175819-8lzd, both Idle.
[STEP] Step 2: Clicked QA-20261201-175819-8lzd in the sidebar — the agent page at /agents/qa-20261201-175819-8lzd-ndmodbw6r8 opened. Screenshot: step2-agent-selected.png.
[STEP] Step 3: Checked agent status — the header shows "idle", which satisfies the running-or-idle requirement.
[STEP] Step 4: Typed "Hello! What is 2+2?" and submitted with Enter, then clicked Send. The chat moved to session "Basic Arithmetic Question Check" and the message list shows one user message, "Hello! What is 2+2?". The snapshot taken right after Enter still showed the text in the input, so the first submit may have been delayed; I saw no duplicate message. Screenshots: step4-message-sent.png, step4-after-send-click.png.
[STEP] Step 5: Waited for a response — "2 + 2 = 4." appeared well within the 3-minute limit, and the sidebar changed to "Last active less than a minute ago".
[STEP] Step 6: Verified the response mentions "4" — it does ("2 + 2 = 4."). Screenshot taken: step4-after-send-click.png.
