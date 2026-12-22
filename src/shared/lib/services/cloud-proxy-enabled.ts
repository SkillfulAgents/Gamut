import { isAuthMode } from '@shared/lib/auth/mode'

/**
 * Only a local Electron host can drive a cloud deployment or expose its Team Brain to local agents.
 * An auth-mode deployment proxying to another could loop or forward an organization-wide credential.
 * Keep this in step with discovery (docs/cloud-workspace.md).
 */
export function isCloudProxyEnabled(): boolean {
  return process.type === 'browser' && !isAuthMode()
}
