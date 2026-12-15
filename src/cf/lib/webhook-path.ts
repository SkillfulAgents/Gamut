/**
 * The paths a local webhook relay answers on Cloudflare, where its public URL
 * is the Worker's own origin. Kept free of imports: the Worker's entry loads
 * it before anything boots.
 */
export function isWebhookPath(pathname: string): boolean {
  return pathname.startsWith('/hooks/')
}
