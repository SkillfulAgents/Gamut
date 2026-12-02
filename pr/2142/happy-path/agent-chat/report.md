[TEST_PASS]
[REASON] Sent "Hello! What is 2+2?" to agent QA-20261202-023906-cwzb and verified the reply contains "4".
[STEP] Step 1: Navigated to http://localhost:47891. The Gamut sidebar loaded and listed QA-20261202-023906-cwzb under Your Agents. No errors.
[STEP] Step 2: Clicked QA-20261202-023906-cwzb in the sidebar. The agent page at /agents/qa-20261202-023906-cwzb-wgkcz3aoej opened.
[STEP] Step 3: Checked agent status. The header shows "idle", which satisfies the running-or-idle requirement.
[STEP] Step 4: Typed "Hello! What is 2+2?" into the message composer and clicked Send. A new session "Basic Arithmetic Question" opened and the message appeared in the message list.
[STEP] Step 5: Waited for a response. The reply "2 + 2 = 4." was already in the message list when checked, so no wait was needed. The agent returned to "idle" in the header and the sidebar.
[STEP] Step 6: Verified the response mentions "4" ("2 + 2 = 4."). Took a screenshot (step6-response-verified.png) showing the user message and the reply.

No bugs found. Screenshots taken: step2-3-agent-idle.png and step6-response-verified.png.
