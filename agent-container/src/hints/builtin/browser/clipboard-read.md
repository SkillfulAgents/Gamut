---
name: clipboard-read
description: Refuses the first clipboard read in browser_eval and tells the agent how to get a copied value without reading the clipboard
triggers:
  - event: PreToolUse
    tool: mcp__browser__browser_eval
    input:
      script: "*clipboard.read*"
repeat: turn
deny: true
---
This clipboard read was not run: reading the clipboard needs a permission the agent's browser does not grant on its own, so the read is refused or waits on a permission prompt until the call times out. To get a value the page copies, wrap `navigator.clipboard.writeText` in one `browser_eval` so it saves its argument on `window`, click the page's copy control again, then return the saved value. If you need what is already on the clipboard, run the same call again; it will run.
