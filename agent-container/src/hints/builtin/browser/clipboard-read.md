---
name: clipboard-read
description: When a browser_eval reads the clipboard, tells the agent not to repeat a refused or timed-out read and how to get a copied value
triggers:
  - event: PreToolUse
    tool: mcp__browser__browser_eval
    input:
      script: "*clipboard.read*"
repeat: turn
---
Reading the clipboard in the page needs a permission the agent's browser does not grant on its own: the read is refused, or it waits on a permission prompt until the call times out. If that happened, don't run the read again. To get a value the page copies, wrap `navigator.clipboard.writeText` in one `browser_eval` so it saves its argument on `window`, click the page's copy control again, then return the saved value.
