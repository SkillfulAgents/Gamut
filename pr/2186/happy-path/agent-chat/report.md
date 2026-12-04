[TEST_PASS]
[REASON] Sent "Hello! What is 2+2?" to agent QA-20261204-031228-7zx9 in the browser and confirmed the reply contains "4".
[STEP] 1. Navigated to http://localhost:47891 — the Gamut home page loaded with the sidebar listing agents QA-20261204-031229-so2u and QA-20261204-031228-7zx9.
[STEP] 2. Clicked QA-20261204-031228-7zx9 in the sidebar — the agent page opened at /agents/qa-20261204-031228-7zx9-zfjeguggb2. Screenshot taken (step2-agent-selected.png).
[STEP] 3. Verified status — the header and sidebar both show "idle", which satisfies the running-or-idle requirement.
[STEP] 4. Typed "Hello! What is 2+2?" in the message input and clicked Send — a new session "Basic Arithmetic Question" was created, the user message appeared, and the activity indicator showed "Working...".
[STEP] 5. Waited up to 3 minutes for the response — "Working..." cleared and the status returned to "idle" with the reply "2 + 2 = 4." visible. The wait took the full 180s timeout before the page reached that state.
[STEP] 6. Verified the response mentions "4" — "2 + 2 = 4." is shown in the message list. Screenshot taken (step6-response-verified.png).
