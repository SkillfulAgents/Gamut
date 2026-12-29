import type { Context } from 'hono'
import { IOS_STORE_URL, PLAY_STORE_URL } from '@shared/lib/auth/mobile-links'

// Mounted under /api so even old service workers cannot serve the app
// shell. A missing app must never send a pairing fragment to analytics,
// crash reporting, a login redirect, or a third-party asset.
export function mobileInstallPage(c: Context) {
  const nonce = crypto.randomUUID()
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('X-Robots-Tag', 'noindex, nofollow')
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Content-Security-Policy', [
    "default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'none'",
    `script-src 'nonce-${nonce}'`, `style-src 'nonce-${nonce}'`,
  ].join('; '))
  return c.html(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<script nonce="${nonce}">
function clearPairingLink() {
  history.replaceState(null, '', location.pathname)
}
clearPairingLink()
addEventListener('hashchange', clearPairingLink)
addEventListener('pageshow', clearPairingLink)
</script>
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Connect Gamut</title>
<style nonce="${nonce}">
body{max-width:30rem;margin:12vh auto;padding:0 1.5rem;font:1.05rem/1.5 system-ui,sans-serif}
h1{font-size:1.9rem;line-height:1.16}
a{display:inline-block;margin:.25rem .4rem .25rem 0;padding:.75rem 1rem;border-radius:2rem;
background:#185cce;color:white;font-weight:600;text-decoration:none}
a:focus-visible{outline:3px solid currentColor;outline-offset:-5px}
</style></head>
<body><main><h1>Connect Gamut on your phone</h1>
<p>This link pairs the Gamut app with your workspace. Keep it private.</p>
<p>Install the app, then return to <strong>Settings → Mobile</strong> in your workspace for a fresh code.
If the app is already installed, open it and scan a new code.</p>
<a rel="noreferrer" href="${PLAY_STORE_URL}">Get it on Google Play</a>
<a rel="noreferrer" href="${IOS_STORE_URL}">Get it on the App Store</a>
</main></body></html>`)
}
