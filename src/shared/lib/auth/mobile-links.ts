/** Renderer-safe. Never use a request Host header to choose a pairing destination. */
export const MOBILE_INSTALL_PATH = '/api/auth/mobile/connect'
export const IOS_STORE_URL = 'https://apps.apple.com/app/id6801340586'
export const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=so.gamut.app'

export interface PairingToken {
  token: string
  expiresAt: string
  deploymentUrl: string
  androidAppLinks?: boolean
}

// A single production tenant label. Reject userinfo, ports, paths, query,
// fragments, deceptive suffixes and other environments.
export function hostedOrigin(value: string): string | undefined {
  const match = /^(https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ongamut\.so)\/?$/i.exec(value)
  return match?.[1].toLowerCase()
}

export function canPairWithAndroidLink(pairing: PairingToken): boolean {
  return pairing.androidAppLinks === true && !!hostedOrigin(pairing.deploymentUrl)
}

export function buildDeepLink(pairing: PairingToken, android: boolean): string {
  if (android && canPairWithAndroidLink(pairing)) {
    // No query string. The app derives the workspace from the verified host.
    return `${hostedOrigin(pairing.deploymentUrl)}${MOBILE_INSTALL_PATH}#v=1&token=${encodeURIComponent(pairing.token)}`
  }
  return `gamut://connect?v=1&url=${encodeURIComponent(pairing.deploymentUrl)}&token=${encodeURIComponent(pairing.token)}`
}
