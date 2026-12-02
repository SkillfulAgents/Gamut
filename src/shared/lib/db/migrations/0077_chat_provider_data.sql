ALTER TABLE `chat_integration_sessions` ADD `provider_data` text;
--> statement-breakpoint
ALTER TABLE `chat_integrations` ADD `provider_data` text;
--> statement-breakpoint
-- Only prerelease builds stored Teams addresses and cards in separate tables.
-- Empty sources let a fresh install run the same copy-and-drop statements.
CREATE TABLE IF NOT EXISTS teams_conversation_references (
  integration_id TEXT, external_id TEXT, tenant_id TEXT, app_id TEXT, service_url TEXT,
  conversation_id TEXT, team_id TEXT, scope_id TEXT, scope_type TEXT, thread_root TEXT, originator_id TEXT
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS teams_cards (
  token TEXT, integration_id TEXT, external_id TEXT, request_id TEXT, respondent_id TEXT,
  activity_id TEXT, payload TEXT, created_at INTEGER
);
--> statement-breakpoint
-- Only carry forward addresses learned by the currently registered bot.
CREATE VIEW teams_preview_addresses AS
SELECT ref.integration_id, ref.external_id, ref.team_id, ref.service_url, display_name,
  json_patch('{}', json_object(
    'tenantId', lower(ref.tenant_id), 'appId', lower(ref.app_id), 'scopeId', ref.scope_id, 'scopeType', ref.scope_type,
    'serviceUrl', ref.service_url, 'conversationId', ref.conversation_id, 'originatorId', lower(ref.originator_id),
    'teamId', ref.team_id, 'threadRoot', ref.thread_root, 'displayName', display_name
  )) AS address
FROM teams_conversation_references AS ref
-- Supplies a null display_name on previews predating that column.
NATURAL LEFT JOIN (SELECT NULL AS display_name)
JOIN chat_integrations AS i ON i.id = ref.integration_id AND i.provider = 'teams'
  AND lower(json_extract(i.config, '$.tenantId')) = lower(ref.tenant_id)
  AND lower(json_extract(i.config, '$.appId')) = lower(ref.app_id);
--> statement-breakpoint
WITH installed_teams AS (
  SELECT integration_id, team_id, max(service_url) AS service_url
  FROM teams_preview_addresses WHERE team_id IS NOT NULL
  GROUP BY integration_id, team_id
)
UPDATE chat_integrations AS i SET provider_data = json_object(
  'tenantId', lower(json_extract(i.config, '$.tenantId')), 'appId', lower(json_extract(i.config, '$.appId')),
  'teams', json((SELECT json_group_array(json_object('id', team_id, 'serviceUrl', service_url))
            FROM installed_teams WHERE integration_id = i.id))
)
WHERE id IN (SELECT integration_id FROM installed_teams);
--> statement-breakpoint
UPDATE chat_integration_sessions AS s
SET provider_data = json_object('reference', json_patch(ref.address, json_object('displayName', coalesce(ref.display_name, s.display_name))))
FROM teams_preview_addresses AS ref
WHERE s.integration_id = ref.integration_id AND s.external_chat_id = ref.external_id;
--> statement-breakpoint
-- A first message can be queued before the host has created its session.
UPDATE integration_deliveries AS d SET envelope = json_set(d.envelope, '$.route.sessionReference', json(ref.address))
FROM teams_preview_addresses AS ref
WHERE d.integration_id = ref.integration_id AND d.external_id = ref.external_id
  AND (d.state IN ('pending', 'preparing', 'sending') OR d.notice_state IN ('pending', 'sending'))
  AND d.envelope IS NOT NULL;
--> statement-breakpoint
-- A previously issued card belongs to the current session for its chat.
-- Ignore expired cards and chats that have since been archived or uninstalled.
WITH active_cards AS (
  SELECT c.*,
    (SELECT s.id FROM chat_integration_sessions s
     WHERE s.integration_id = c.integration_id AND s.external_chat_id = c.external_id
       AND s.archived_at IS NULL AND s.provider_data IS NOT NULL
     ORDER BY s.updated_at DESC, s.id DESC LIMIT 1) AS session_row
  FROM teams_cards c WHERE c.created_at > (unixepoch() - 7 * 86400) * 1000 AND json_valid(c.payload)
), session_cards AS (
  SELECT session_row, json_group_object(token, json_object(
    'respondentId', lower(respondent_id), 'requestId', request_id, 'activityId', activity_id,
    'createdAt', created_at, 'card', json(payload)
  )) AS cards FROM active_cards WHERE session_row IS NOT NULL GROUP BY session_row
)
UPDATE chat_integration_sessions AS s SET provider_data = json_set(s.provider_data, '$.cards', json(c.cards))
FROM session_cards AS c WHERE s.id = c.session_row;
--> statement-breakpoint
DELETE FROM chat_integration_access
WHERE integration_id IN (SELECT id FROM chat_integrations WHERE provider = 'teams');
--> statement-breakpoint
DROP VIEW teams_preview_addresses;
--> statement-breakpoint
DROP TABLE teams_cards;
--> statement-breakpoint
DROP TABLE teams_conversation_references;
