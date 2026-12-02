/**
 * The query parameter the link in an invited person's DM carries their email
 * in: the sign-in page opens on sign-up with it filled in. Shared with the renderer.
 */
export const JOIN_LINK_PARAM = 'join'

export const DIRECTORY_INVITES_PATH = '/api/team-directories/invites'
export const directoryInvitePath = (userId: string) => `${DIRECTORY_INVITES_PATH}/${encodeURIComponent(userId)}`
