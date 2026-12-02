---
name: pkill-f-self-match
description: Refuses the first pkill -f call of each turn, since its pattern also matches the shell running the command
triggers:
  - event: PreToolUse
    tool: Bash
    input:
      command: pkill *-f *
repeat: turn
deny: true
---
This command was not run. A Bash command runs inside a shell whose own command line holds the whole command, so `pkill -f <pattern>` also matches that shell and kills it: the call ends with exit 144 and nothing after the pkill runs.

Check whether the pattern, as written, appears in your command's text (it does unless it is a bracket class). If it does, either:
- write one character of it as a bracket class, e.g. `pkill -f '[m]y-server'`, which matches `my-server` but not its own text; or
- run `pgrep -af <pattern>` as a call of its own, ignore the line for the shell running pgrep, then `kill` the ids you picked in a later call.

If the pattern cannot match its own text, run the same command again; it will run.
