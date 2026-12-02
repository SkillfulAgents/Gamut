/**
 * Team directories: a workspace's people as another system lists them (Slack
 * first). Gamut asks each connected directory for everyone in it, caches the
 * list, and does all searching, merging and ranking itself, so a provider only
 * lists people (and, optionally, messages them).
 *
 * Nothing outside `providers/` may know which provider it is talking to: a
 * second provider implements `TeamDirectoryProvider` and registers itself.
 */
import type { z } from 'zod'
import type { VerificationProfile } from '@shared/lib/services/webhook-endpoint-schema'
import type { IntegrationRelayBinding } from '../agent-integrations/transport'

/** One person as a directory lists them. Bots, guests and deactivated accounts are never listed. */
export interface DirectoryUser {
  provider: string
  /** The directory's workspace (Slack team or enterprise id). */
  tenantId: string
  /** The person's id in that workspace. */
  remoteId: string
  name: string
  email?: string
  /** Whether the provider vouches that `email` is the person's. Only a verified email merges people or names a Gamut account. */
  emailVerified: boolean
  avatarUrl?: string
}

/**
 * What `notifyUser` sends: one line saying what happened, an optional quote
 * (the message someone was mentioned in), and a link into Gamut. Plain text:
 * the provider formats and escapes it.
 */
export interface DirectoryMessage {
  headline: string
  quote?: string
  link: { label: string; url: string }
}

/** A connected directory, opened with its credentials. */
export interface TeamDirectory {
  /** Everyone in the directory. Filtering happens in Gamut, never in the provider. */
  listUsers(): Promise<DirectoryUser[]>
  /** Sends a person a message outside Gamut (a Slack DM). Absent when the provider cannot. */
  notifyUser?(user: DirectoryUser, message: DirectoryMessage): Promise<void>
  /** Verifies which directory member is claiming an invitation in the browser. */
  inviteIdentity?: {
    authorizationUrl(input: { redirectUrl: string; state: string; challenge: string; email: string }): string
    verify(input: { redirectUrl: string; state: string; verifier: string; code: string }): Promise<{ tenantId: string; remoteId: string }>
  }
}

/** A field of a provider's connect form. */
export interface DirectoryCredentialField {
  key: string
  label: string
  placeholder?: string
  /** Rendered as a password input. */
  optional?: boolean
  choices?: { value: string; label: string }[]
  secret?: boolean
}

/** What the Settings tab shows for a provider: the renderer draws the form from this alone. */
export interface DirectoryProviderInfo {
  id: string
  label: string
  description: string
  fields: DirectoryCredentialField[]
  /** How to get the credentials, in order. */
  steps: string[]
  /** A page that does most of the setup (Slack's "create an app" with a manifest). */
  setupLink?: { label: string; href: string }
}

export interface ProvisioningMode extends DirectoryProviderInfo {
  usesBrowser: boolean
}

/** Public setup details for an already configured directory. */
export interface ProvisioningDetails {
  mode: string
  values?: { label: string; value: string }[]
  links?: { label: string; href: string }[]
  packageName?: string
}

/** What verifying credentials learned about the workspace they open. */
export interface DirectoryTenant {
  tenantId: string
  tenantName: string
  /** What works but is limited (a missing optional scope), for the admin. */
  notices?: string[]
}

export interface StoredDirectoryConnection<C> {
  id: string
  tenantId: string
  credentials: C
}

/**
 * A kind of directory. Registered once (`registry.ts`); everything that uses a
 * directory goes through this, so a new provider needs nothing else.
 */
export interface TeamDirectoryProvider<C = unknown> {
  info: DirectoryProviderInfo
  /** An invitation from this provider requires its verified identity before an account is linked. */
  requiresInviteIdentity?: true
  /** Optional notification setup advertised separately from search and agent creation. No network request. */
  invitationMessages?(credentials: C): { enabled: boolean; description: string }
  /** What the connect form posts; stored sealed. */
  credentialsSchema: z.ZodType<C>
  /**
   * Checks the credentials and names their workspace. Throws
   * `DirectoryConnectError` with a message for the admin when they cannot be used.
   */
  verify(credentials: C): Promise<DirectoryTenant>
  open(connection: StoredDirectoryConnection<C>): TeamDirectory
  /** Present when the directory can also create agents' own apps in its workspace. */
  provisioning?: AgentIdentityProvisioning<any>
}

/**
 * Creating each agent its own app, with its own name, handle and icon, in the
 * directory's workspace (Slack first). Its credentials are separate from the
 * directory's and may rotate; the host keeps them fresh
 * (team-directory/provisioning.ts).
 */
export interface AgentIdentityProvisioning<P> {
  /** The agent integration provider whose apps this creates: 'slack'. */
  integrationProvider: string
  /** Required agent role to create or manage resources with this directory's credentials. Defaults to the integration's management role. */
  managementAccess?: 'owner' | 'user'
  /** The form for its credentials, drawn as the directory's own is. */
  info: Omit<DirectoryProviderInfo, 'id' | 'label'> & { modes?: ProvisioningMode[] }
  /** A provisioning mode can reuse the directory grant. Only the provider can construct those credentials. */
  fromDirectory?(input: unknown, directory: StoredDirectoryConnection<unknown>): Promise<P>
  /** Retains authorization needed to manage apps created in another provisioning mode. */
  retainPrevious?(incoming: P, previous: P): P
  credentialsSchema: z.ZodType<P>
  /**
   * Checks credentials an admin pasted and returns what to store, rotated
   * already where the provider rotates. With `tenant`, they must be for that
   * workspace (a directory already connected); without, they name their own
   * (a directory being connected with them). Throws `DirectoryConnectError`
   * for the admin.
   */
  verify(credentials: P, tenant?: { tenantId: string }): Promise<P>
  /** When stored credentials should be rotated before they are next used. */
  needsRotation?(credentials: P, now: number): boolean
  /** Fresh credentials. Throws `ProvisioningCredentialsError` when they can't be renewed (the chain is broken). */
  rotate?(credentials: P): Promise<P>
  open(credentials: P): AgentIdentityProvisioner
  /**
   * Present when these credentials alone can connect the directory: the host
   * creates the directory's own app with them and a person installs it. The
   * admin pastes one token instead of making an app by hand. It is deleted as
   * agents' apps are (`AgentIdentityProvisioner.deleteApp`).
   */
  directoryApp?: DirectoryAppProvisioning<P>
  /** An existing directory authorizes app management in the provider's browser. */
  authorization?: {
    authorize(input: unknown, directory: StoredDirectoryConnection<unknown>, redirectUrl: string): Promise<{ url: string; context: unknown }>
    complete(context: unknown, code: string, redirectUrl: string): Promise<P>
  }
  /**
   * The provider's install page returns only to HTTPS addresses (Slack). The
   * host then offers `directoryApp` only on an HTTPS public URL, and checks
   * before verifying, which may spend the credentials.
   */
  httpsRedirectsOnly?: boolean
}

/** Creating and installing the directory's own app with app-creation credentials. */
export interface DirectoryAppProvisioning<P> {
  create(credentials: P, input: { redirectUrl: string }): Promise<CreatedDirectoryApp>
  /** Finishes the install the person approved; returns the directory's credentials (what the provider's `credentialsSchema` takes). */
  completeInstall(credentials: P, app: ProvisionedAppRecord, code: string, redirectUrl: string): Promise<unknown>
}

/** The directory's own app, created but not installed yet. */
export interface CreatedDirectoryApp {
  /** What installing and deleting it needs; never sent to a client. */
  app: ProvisionedAppRecord
  /** The URL that installs it; the host adds its own `state`. */
  installUrl: string
}

/** What an agent's app is made from. */
export interface AgentAppIdentity {
  name: string
  description?: string
  /** Hex, the app's background. */
  backgroundColor?: string
  /** A square PNG of at least 512px: the agent's avatar. */
  icon?: Uint8Array
  outlineIcon?: Uint8Array
}

/**
 * An agent's app as the provider created it: what it needs to install, rename
 * or delete it again. Stored in the integration's config; never sent to a client.
 */
export type ProvisionedAppRecord = Record<string, unknown>

export type AppPublicationStatus = 'submitted' | 'published' | 'rejected'
export interface ProvisioningOperation {
  id: string
  record: ProvisionedAppRecord
  save(record: ProvisionedAppRecord): Promise<void>
}

export interface CreatedAgentApp {
  /** External installs are confirmed by the provider's installation events. */
  installMode?: 'external'
  publicationStatus?: AppPublicationStatus
  workloadStatus?: 'onboarding' | 'enabled'
  app: ProvisionedAppRecord
  /** Config fields the integration's runtime needs from the app (Slack's signing secret). */
  config: Record<string, unknown>
  /** The URL that installs it; the host adds its own `state`. */
  installUrl: string
  /** The relay endpoint's signature check, once the app has a secret. */
  verification?: VerificationProfile
  /** Whether the icon was set. A failure doesn't fail the app: it can be set again later. */
  iconSet: boolean
  /** Where its settings are, for a person: Slack's app page. */
  settingsUrl?: string
}

export interface AgentIdentityProvisioner {
  sharedRelay?(): Promise<IntegrationRelayBinding>
  details?(): Promise<ProvisioningDetails>
  downloadPackage?(): Uint8Array
  createApp(input: AgentAppIdentity & { webhookUrl: string; redirectUrl: string; operation?: ProvisioningOperation }): Promise<CreatedAgentApp>
  getPublicationStatus?(app: ProvisionedAppRecord, lastKnown?: AppPublicationStatus): Promise<AppPublicationStatus>
  /** Finishes the install the person approved; returns the config fields that connect the integration (Slack's bot token). */
  completeInstall(app: ProvisionedAppRecord, code: string, redirectUrl: string): Promise<Record<string, unknown>>
  deleteApp(app: ProvisionedAppRecord, lastKnown?: AppPublicationStatus): Promise<void>
  /** Renames the app (name and handle) and sets a new icon; what is absent stays. */
  updateApp(app: ProvisionedAppRecord, input: Partial<AgentAppIdentity>): Promise<{ iconSet?: boolean; app?: ProvisionedAppRecord; publicationStatus?: AppPublicationStatus }>
}

/** Provisioning credentials that can't be renewed: an admin must add new ones. */
export class ProvisioningCredentialsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProvisioningCredentialsError'
  }
}

/** Credentials a provider refused, with a message an admin can act on. */
export class DirectoryConnectError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'DirectoryConnectError'
  }
}
