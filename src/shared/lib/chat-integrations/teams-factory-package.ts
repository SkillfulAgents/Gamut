import { z } from 'zod'
import { zipSync } from 'fflate'
import { teamsManifest } from './teams-manifest'

/** The tenant activates one Microsoft 365 package for every Agentic User created from this blueprint. */
export function teamsFactoryPackage(blueprintId: string, icons: { color: Uint8Array; outline: Uint8Array }, version = '1.0.0') {
  const appId = z.uuid().toLowerCase().parse(blueprintId)
  const { name, description, developer, accentColor } = teamsManifest({
    appId, version, name: 'Gamut Agent Factory', description: 'Create Gamut agents that people can find and message in Microsoft Teams.',
  })
  const schema = 'https://developer.microsoft.com/json-schemas/teams/'
  const file = 'agentic-user.json'
  const templateId = 'gamut-agentic-user'
  const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value, null, 2))
  return zipSync({
    'manifest.json': json({
      $schema: schema + 'v1.30/MicrosoftTeams.schema.json', manifestVersion: '1.30', version, id: appId,
      name, description, developer, accentColor, icons: { color: 'color.png', outline: 'outline.png' },
      agenticUserTemplates: [{ id: templateId, file }],
    }),
    [file]: json({ $schema: schema + 'vDevPreview/MicrosoftTeams.AgenticUser.schema.json', schemaVersion: '0.1.0-preview',
      id: templateId, agentIdentityBlueprintId: appId, communicationProtocol: 'activityProtocol' }),
    'color.png': icons.color, 'outline.png': icons.outline,
  }, { level: 0 })
}
