---
name: decide-in-scripts
description: Points to the decision model when the agent writes code that may run on its own
triggers:
  - event: PostToolUse
    tool: Write
    input:
      file_path: '*.py'
  - event: PostToolUse
    tool: Write
    input:
      file_path: '*.js'
  - event: PostToolUse
    tool: Write
    input:
      file_path: '*.ts'
  - event: PostToolUse
    tool: Write
    input:
      file_path: '*.sh'
  - event: PostToolUse
    tool: Bash
    input:
      command: '*>*.py*'
  - event: PostToolUse
    tool: Bash
    input:
      command: '*>*.js*'
    input_not:
      command: '*.json*'
  - event: PostToolUse
    tool: Bash
    input:
      command: '*>*.ts*'
  - event: PostToolUse
    tool: Bash
    input:
      command: '*>*.sh*'
repeat: once
---
Most scripts need no decision model. But if this one will run unattended and must judge each new input by meaning (route, flag, classify), keyword rules fit to your samples will miss or misroute new wording: send every input to the decision model instead, act only above a probability threshold, and fall back to your safe default when unsure or when the call fails. Read `/opt/gamut/docs/decisions.md` before finishing it.
