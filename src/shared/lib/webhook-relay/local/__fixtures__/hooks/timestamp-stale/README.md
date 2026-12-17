# timestamp-stale

Slack-profile request whose timestamp is 301s old (tolerance 300s) →
401, no insert, rejected counter bumped. Correctly signed — only the replay
window fails.
