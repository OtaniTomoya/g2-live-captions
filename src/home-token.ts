import { z } from 'zod'

// Routing hint only. Only the user's server can authenticate this credential.
const claims = z.strictObject({
  iss: z.string().regex(/^[a-f0-9]{32}$/),
  iat: z.int().positive(),
  exp: z.int().positive(),
})
export const homeToken = z
  .string()
  .min(80)
  .max(2048)
  .pipe(z.jwt({ alg: 'HS256' }))
  .refine((value) => {
    try {
      const [, payload, signature] = value.split('.')
      if (!payload || signature?.length !== 43) return false
      const data = claims.parse(JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))))
      return data.exp - data.iat >= 86400
    } catch {
      return false
    }
  })
export const jwtPattern = /eyJ[A-Za-z0-9_-]{8,256}\.[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{32,512}/g
export function includesHomeToken(value: string) {
  for (const [token] of value.matchAll(jwtPattern)) {
    if (homeToken.safeParse(token.slice(0, token.lastIndexOf('.') + 44)).success) return true
  }
  return false
}
