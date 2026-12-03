---
name: detached-bash
description: Warns once per turn when a Bash command looks like it could leave a worker untracked
triggers:
  - event: PreToolUse
    tool: Bash
    input: { command: '* &' }
  - event: PreToolUse
    tool: Bash
    input: { command: '* & echo *$!*' }
  - event: PreToolUse
    tool: Bash
    input: { command: '* & kill -0 *' }
  - event: PreToolUse
    tool: Bash
    input: { command: '*nohup *& *' }
  - event: PreToolUse
    tool: Bash
    input: { command: '*setsid *& *' }
  - event: PreToolUse
    tool: Bash
    input: { command: '*setsid -f *' }
  - event: PreToolUse
    tool: Bash
    input: { command: '*setsid --fork *' }
  - event: PreToolUse
    tool: Bash
    input: { command: 'disown *' }
  - event: PreToolUse
    tool: Bash
    input: { command: '*& disown *' }
repeat: turn
deny: true
---
If this shell exits while a worker is still running, the worker has no tracked task keeping the session active. The container can go to sleep at its idle timeout (30 minutes by default) and stop the worker mid-run.

To keep the job tracked, run the worker in the foreground of a Bash call with `run_in_background: true`. Log redirection is fine, e.g. `python3 worker.py >> worker.log 2>&1`. If the shell starts several workers, have it `wait` for them before exiting.

If the shell already waits for the worker, the command only quotes an example, or you deliberately want an untracked job, you can retry the original command this turn.
