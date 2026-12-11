---
name: no-sleep-wait
description: Refuses the first long Bash sleep in each turn and points the agent to schedule_resume
# Long waits only: whole seconds ending in 0 (10, 30, 120), the same with an s, or minutes.
# A short pause such as `sleep 2` after starting a server does not match.
triggers:
  - event: PreToolUse
    tool: Bash
    input: { command: 'sleep *0 *' }
  - event: PreToolUse
    tool: Bash
    input: { command: 'sleep *0s *' }
  - event: PreToolUse
    tool: Bash
    input: { command: 'sleep *m *' }
  - event: PreToolUse
    tool: Bash
    input: { command: 'do sleep *0 *' }
  - event: PreToolUse
    tool: Bash
    input: { command: 'do sleep *0s *' }
  - event: PreToolUse
    tool: Bash
    input: { command: 'do sleep *m *' }
repeat: turn
deny: true
---
Don't wait with `sleep`. Check the status of what you are waiting for once now, and tell the user what you found. If it needs more time: in the main conversation, call `schedule_resume` with a wake time and end your turn; in a subagent, finish and report the status back.
