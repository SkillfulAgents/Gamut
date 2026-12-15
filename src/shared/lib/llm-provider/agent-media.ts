export const mediaInstructions = `API base: process.env.SUPERAGENT_HOST_API_URL (remove its trailing slash) + "/llm-runtime/s/" + encodeURIComponent(process.env.GAMUT_SESSION_ID) + "/media". Append the paths below. Send Authorization: Bearer <process.env.PROXY_TOKEN> and Content-Type: application/json only to this base. Never retry a generation after a timeout or network failure.`

export async function sendMedia(request: Request, url: string,
  authorize: (rejected?: number) => Promise<{ headers: Record<string, string>; generation?: number }>,
  send: typeof fetch = fetch, rejected?: (response: Response) => Promise<boolean>) {
  const body = request.method === 'POST' ? await request.text() : undefined
  const attempt = (headers: Record<string, string>) => send(url, {
    method: request.method, body, redirect: 'error', signal: request.signal,
    headers: { 'content-type': 'application/json', ...headers },
  })
  const auth = await authorize()
  const result = await attempt(auth.headers)
  if (auth.generation === undefined || (result.status !== 401 && !await rejected?.(result))) return result
  await result.body?.cancel()
  return attempt((await authorize(auth.generation)).headers)
}
