import { hkdfSync } from 'node:crypto'
import { errors, jwtVerify, SignJWT } from 'jose'
import { z } from 'zod'
import { getOrCreateAuthSecret } from '../auth/secret'

const reviewContext = z.object({
  requestId: z.string().min(1), chatId: z.string().min(1), respondentId: z.uuid(),
})

// Button data is visible to the client. Bind the review to its installation,
// chat and respondent with a key that survives rotation of the Microsoft secret.
async function reviewKey(integrationId: string) {
  return Buffer.from(hkdfSync('sha256', await getOrCreateAuthSecret(), 'gamut-teams-review-v1', integrationId, 32))
}

export async function signTeamsReview(integrationId: string, context: z.infer<typeof reviewContext>) {
  return new SignJWT(reviewContext.parse(context)).setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('7d').sign(await reviewKey(integrationId))
}

export async function readTeamsReview(integrationId: string, token: string) {
  const key = await reviewKey(integrationId)
  try {
    const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'], requiredClaims: ['exp'] })
    return reviewContext.safeParse(payload).data
  } catch (error) {
    if (error instanceof errors.JOSEError) return undefined
    throw error
  }
}
