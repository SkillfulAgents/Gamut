import { getProvider, type ConnectNotice } from '@shared/lib/account-providers/service-catalog'

/** A notice from the catalog, with the service it is shown for. */
export interface ShownConnectNotice extends ConnectNotice {
  name: string
  iconSlug: string
}

/**
 * The notice to show before a login to this catalog toolkit, or null when its
 * entry has none and its login opens at once.
 */
export function getConnectNotice(toolkit: string): ShownConnectNotice | null {
  const provider = getProvider(toolkit)
  if (!provider?.connectNotice) return null
  return { ...provider.connectNotice, name: provider.displayName, iconSlug: provider.slug }
}
