import type { GithubVolumeConfig } from './github-schema'
import { VolumeError } from './volume-error'

// Unset counts as packaged, so a shipped build never reads the dev token.
// TODO: replace the dev token with the platform's GitHub App installation token.
function devToken(): string | undefined {
  return process.env.SUPERAGENT_IS_PACKAGED === '0' ? process.env.SUPERAGENT_DEV_GITHUB_DRIVE_TOKEN || undefined : undefined
}

/** The token container git uses for a GitHub drive's repository. One place, so the platform mint replaces only this. */
export async function githubDriveToken(_drive: GithubVolumeConfig): Promise<string> {
  const token = devToken()
  if (token) return token
  throw new VolumeError('GitHub drive token is not available', 503)
}
