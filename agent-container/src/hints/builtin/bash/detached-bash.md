---
name: detached-bash
description: Warns on the first detached shell launch each turn and shows how to keep the job tracked
triggers:
  - event: PreToolUse
    tool: Bash
    bash: detached
repeat: turn
deny: true
---
A child left running after its Bash shell exits has no task keeping the session active. Once the container reaches its idle timeout (30 minutes by default), it can go to sleep and stop the child mid-run.

Run the worker itself in the foreground of the shell and set `run_in_background: true` on the Bash tool call. Remove the background operator `&` and any `nohup`, `setsid` or `disown`. You can keep log redirection, for example `python3 worker.py >> worker.log 2>&1`. The returned task ID then tracks the worker until it exits. If the shell launches several workers in parallel, have it `wait` for them before exiting.

If the shell already manages the child's lifetime, or you deliberately want an untracked child, you can retry the original command in this turn.
