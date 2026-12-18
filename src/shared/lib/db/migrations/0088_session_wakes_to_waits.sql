-- Both timestamps are epoch milliseconds. Callers compare the original creation time to their wait.
INSERT INTO session_waits (id, kind, waiter_key, on_key, data, created_at)
SELECT id, 'wake', 'session:' || agent_slug || '/' || resume_session_id, 'wake',
  json_object(
    'waiter', json_object('type', 'session', 'agentSlug', agent_slug, 'sessionId', resume_session_id),
    'on', json_object('kind', 'wake'),
    'wakeAt', next_execution_at, 'scheduleExpression', schedule_expression,
    'note', prompt, 'summary', name, 'timezone', timezone, 'createdByUserId', created_by_user_id
  ), created_at
FROM scheduled_tasks WHERE resume_session_id IS NOT NULL AND status = 'pending';
--> statement-breakpoint
DELETE FROM scheduled_tasks WHERE resume_session_id IS NOT NULL AND status = 'pending';
