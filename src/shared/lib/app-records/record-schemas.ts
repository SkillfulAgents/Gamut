/**
 * Every app record key and the Zod schema its value is read and written
 * with. Settings keep their own permissive boundary schema
 * (`config/settings-schema.ts`); the identities here are plain strings.
 */
import { z } from 'zod'

export const SETTINGS_RECORD_KEY = 'settings'
export const TENANT_ID_RECORD_KEY = 'tenant-id'
export const AUTH_SECRET_RECORD_KEY = 'auth-secret'
export const PLATFORM_CLIENT_INSTANCE_ID_RECORD_KEY = 'platform-client-instance-id'
/** The HMAC key signed file URLs are signed with (`signed-file-urls/`). */
export const SIGNED_FILE_URL_SECRET_RECORD_KEY = 'signed-file-url-secret'

/** The bearer token MCP clients present on `/mcp` without auth mode (`mcp-server/installation-token.ts`). */
export const MCP_INSTALLATION_TOKEN_RECORD_KEY = 'mcp-installation-token'

/** Prefix of the per-agent host→container tokens; the agent slug follows. */
export const HOST_CONTAINER_TOKEN_KEY_PREFIX = 'host-container-token:'
export function hostContainerTokenKey(agentSlug: string): string {
  return `${HOST_CONTAINER_TOKEN_KEY_PREFIX}${agentSlug}`
}

/**
 * The host-browser providers that keep a persistent remote context per key: a
 * Browserbase context (Browserbase, platform) or a Steel profile (Steel).
 */
export type BrowserContextProvider = 'browserbase' | 'platform' | 'steel'
export function browserContextKeyPrefix(provider: BrowserContextProvider): string {
  return `browser-context:${provider}:`
}
export function browserContextKey(provider: BrowserContextProvider, key: string): string {
  return `${browserContextKeyPrefix(provider)}${key}`
}

/** The deletion request of one account (`account-deletion/`); the account's id follows. */
export function accountDeletionRequestKey(userId: string): string {
  return `account-deletion-request:${userId}`
}

/**
 * Prefix of the endpoints the local webhook relay receives at; the endpoint id
 * follows. The value's schema is the relay's own (`webhook-relay/local/endpoint-schema.ts`).
 */
export const LOCAL_WEBHOOK_ENDPOINT_KEY_PREFIX = 'webhook-relay-endpoint:'
export function localWebhookEndpointKey(endpointId: string): string {
  return `${LOCAL_WEBHOOK_ENDPOINT_KEY_PREFIX}${endpointId}`
}

/** Any non-empty id: installs from before the database kept whatever the file held. */
export const tenantIdRecordSchema = z.string().trim().min(1)

/** Better Auth refuses shorter secrets; the old file loader regenerated them, so they are never imported. */
export const AUTH_SECRET_MIN_LENGTH = 32
export const authSecretRecordSchema = z.string().min(AUTH_SECRET_MIN_LENGTH)

export const hostContainerTokenRecordSchema = z.string().min(1)
export const browserContextIdRecordSchema = z.string().min(1)
export const platformClientInstanceIdRecordSchema = z.string().trim().min(1)
/** 32 random bytes, base64url. */
export const signedFileUrlSecretRecordSchema = z.string().min(43)

/** `gamut_mcp_` then 32 random bytes, base64url. */
export const MCP_INSTALLATION_TOKEN_PREFIX = 'gamut_mcp_'
export const mcpInstallationTokenRecordSchema = z.string().regex(/^gamut_mcp_[A-Za-z0-9_-]{43}$/)

/** The legacy `host-container-tokens.json` and Browserbase context files: one string per key. */
export const legacyStringMapSchema = z.record(z.string(), z.string())

/** The catalog row and its request receipt are inserted together. A replay can finish its workspace. */
export const agentCreationReceiptSchema = z.object({ slug: z.string().min(1), ready: z.boolean() })
export function agentCreationReceiptKey(userId: string, requestId: string) {
  return `agent-creation:${encodeURIComponent(userId)}:${requestId}`
}
