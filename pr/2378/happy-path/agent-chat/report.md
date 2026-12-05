[TEST_PASS]
[REASON] Opened agent QA-20261205-002154-m6gp, confirmed it was idle, sent "Hello! What is 2+2?" and checked the reply contains 4.
[STEP] Step 1: Navigated to http://localhost:47891 — the Gamut app loaded with the sidebar listing "QA-20261205-002154-m6gp" under Your Agents.
[STEP] Step 2: Clicked "QA-20261205-002154-m6gp" in the sidebar — the agent page opened at /agents/qa-20261205-002154-m6gp-36k5qmvjh9 (screenshot step2-agent-selected.png).
[STEP] Step 3: Checked the agent status — the header shows "idle", which satisfies the running-or-idle requirement.
[STEP] Step 4: Typed "Hello! What is 2+2?" in the message box. Pressing Enter only left the text in the box, so I clicked the Send button. A new session "Basic Arithmetic Question Check" opened with the message shown in the chat (screenshot step4-message-sent.png). The input placeholder says "Press cmd+enter to send", so plain Enter not submitting is consistent with the UI.
[STEP] Step 5: Waited for a response — the reply "2 + 2 = 4." was already in the message list by the time of the next check, and the sidebar and header show the agent back to "idle". No activity indicator was seen during the wait.
[STEP] Step 6: Verified the response contains "4" ("2 + 2 = 4.") and took a screenshot (step4-message-sent.png) showing the reply.
