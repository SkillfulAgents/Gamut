import { getProvider, type ConnectNotice } from '@shared/lib/account-providers/service-catalog'

/** The connected account a login is for, by its catalog toolkit. */
export type LoginService = { toolkit: string }

/** A notice from the catalog, with the service it is shown for. */
export interface ShownConnectNotice extends ConnectNotice {
  name: string
  iconSlug: string
}

/**
 * The notice to show before this login, or null when the service's catalog
 * entry has none and its login opens at once.
 */
export function getConnectNotice(service: LoginService): ShownConnectNotice | null {
  const provider = getProvider(service.toolkit)
  if (!provider?.connectNotice) return null
  return { ...provider.connectNotice, name: provider.displayName, iconSlug: provider.slug }
}
