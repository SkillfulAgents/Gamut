---
name: mailbox-provider-mx
description: Identify the provider when the user asks to connect or use their own mailbox
triggers:
  - event: UserPromptSubmit
    prompt: '\b(?:inbox|mailbox|e-?mail account)(?:\s+(?:is|at))?[\s:.,(<]+[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b'
  - event: UserPromptSubmit
    prompt: '\b(?:connect(?:\s+to)?|link|set\s+up)[\s:,(<]+(?:(?:my|our|this|the|work|personal|e-?mail|address|account)[\s:,(<]+)*[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b'
  - event: PostToolUse
    tool: mcp__user-input__search_connection_options
    input:
      search: email
  - event: PostToolUse
    tool: mcp__user-input__search_connection_options
    input:
      search: mailbox
  - event: PostToolUse
    tool: mcp__user-input__search_connection_options
    input:
      search: inbox
---
Only follow this hint when the user asks you to connect their own mailbox or do work in it, such as reading or organizing their inbox. If the address is just a recipient or a username for another service, continue with that task.

Reuse an account already connected for that address. For a new connection, request only the matching toolkit listed by `mcp__user-input__search_connection_options({"search": "email"})`.

- For Gmail or Google Workspace, call `mcp__user-input__request_connected_account({"toolkit": "gmail"})`.
- For Outlook or Microsoft 365, call `mcp__user-input__request_connected_account({"toolkit": "outlook"})`.
- For Zoho Mail, call `mcp__user-input__request_connected_account({"toolkit": "zoho_mail"})`.

If you have the mailbox address and still need to identify its provider, run `dig +short MX example.com`, replacing `example.com` with just the domain after `@`. `smtp.google.com` and `aspmx.l.google.com` (including its alt hosts) suggest Google Workspace. Hosts under `mail.protection.outlook.com` or `mx.microsoft` suggest Microsoft 365. If the lookup fails or leaves the provider unclear, such as when the records point to a filter or forwarder, ask where the user signs in to read that mailbox.
