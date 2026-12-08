# Usage-data fixtures

Each directory is an agent's Claude config dir (`projects/-workspace/*.jsonl`), used by
`usage-service.test.ts` (ccusage parity, dedup, since filter) and `scripts/compare-usage.ts`.

This repo is public. Fixtures hold usage rows only: `type`, `timestamp`, `message.role`,
`message.model`, `message.usage` and synthetic `requestId` / `message.id` values. No prompts,
responses, tool inputs or results, file paths, account data or credentials.

After adding or changing fixtures, run `node scripts/sanitize-usage-fixtures.mjs` (remaps real
request/message ids 1:1, scrubs subagent descriptions, removes non-transcript files), then
`node scripts/sanitize-usage-fixtures.mjs --check`.
