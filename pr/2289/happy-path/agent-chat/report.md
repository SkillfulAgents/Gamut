[TEST_PASS]
[REASON] Opened the agent QA-20261201-172749-m8cl, confirmed it was idle, sent "Hello! What is 2+2?", and verified the reply contains 4.
[STEP] Step 1: Navigated to http://localhost:47891 — the Gamut app loaded with the sidebar listing QA-20261201-172750-igom and QA-20261201-172749-m8cl.
[STEP] Step 2: Clicked QA-20261201-172749-m8cl in the sidebar — its agent page opened at /agents/qa-20261201-172749-m8cl-m55nr5ar8q.
[STEP] Step 3: Checked the agent status — the header and sidebar both show "idle", which is one of the accepted statuses.
[STEP] Step 4: Typed "Hello! What is 2+2?" into the message input. Pressing Enter only added a newline, because the home input's placeholder says cmd+enter sends. I then clicked the Send button, which opened the new session "Basic Arithmetic Question Check" with my message in the list.
[STEP] Step 5: No wait was needed — the reply "2 + 2 = 4." was already in the message list when I checked, and the status had returned to "idle".
[STEP] Step 6: Verified the response mentions 4 ("2 + 2 = 4.") and took a screenshot of the chat showing the question and answer.
