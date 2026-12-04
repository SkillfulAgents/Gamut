[TEST_PASS]
[REASON] Opened agent QA-20261204-013032-3sqe, verified its idle status, sent "Hello! What is 2+2?", and confirmed the reply contains 4.
[STEP] Navigated to http://localhost:47891 — the Gamut app loaded and the sidebar lists QA-20261204-013032-3sqe, status "Idle".
[STEP] Clicked QA-20261204-013032-3sqe in the sidebar — its agent page opened with the message composer.
[STEP] Verified agent status — the header shows "idle", which satisfies the running-or-idle requirement.
[STEP] Typed "Hello! What is 2+2?" into the message input and pressed Enter — the text stayed in the composer, which matches the placeholder "Press cmd+enter to send", so this is expected behaviour, not a bug.
[STEP] Clicked the Send button — the session "Basic Arithmetic Question Check" was created, the user message appeared in the chat, and the activity indicator showed "Working..." with a streaming reply.
[STEP] Waited up to 3 minutes for the response — the "Working..." indicator cleared and the reply was complete well within the limit.
[STEP] Verified the response and took a screenshot — the assistant replied "2 + 2 = 4.", which mentions 4. The agent returned to idle, and the Context Usage control showed 4%.
