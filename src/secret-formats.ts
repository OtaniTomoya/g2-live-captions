import { jwtPattern } from './home-token'

const explicitFormats: readonly RegExp[] = [
  jwtPattern,
  /ck_live_[A-Za-z0-9_-]{12,}/gi,
  /g2(?:dg|obs|dav|cal|qa|sc|sl|br|pw|pr|ac|ar|bc|bk)_[A-Za-z0-9_-]{43}|g2qg_[a-f0-9]{32}/gi,
  /ZzI6ZzJ(?:kYXZf|jYWxf)[A-Za-z0-9+/]{58}={0,2}/g,
  /github_pat_[A-Za-z0-9_]{32,}/gi,
  /hsk_[A-Za-z0-9._~+/-]{12,}={0,2}/gi,
  /g2rm_[A-Za-z0-9_-]{43}/g,
  /(?:\b|_)(?:tvly|sk|pk|rk|gsk|xai|key|api[-_]?key)[-_][A-Za-z0-9_-]{8,}/gi,
  /(?:\b|_)AIza[0-9A-Za-z_-]{20,}/g,
  /(?:[?&](?:key|token|api_key|access_token)=)[^&\s"']+/gi,
]
export const SECRET_FORMATS: readonly RegExp[] = [...explicitFormats, /\b(?:Bearer|Token|Basic)\s+[^\s"',;]+/gi]
// Prose can use "Basic" and "Token" as ordinary words. Accept them without
// a credential-shaped value, while still refusing even short auth headers.
const scriptFormats: readonly RegExp[] = [
  ...explicitFormats,
  /(?:\b|_)Authorization["']?\s*:\s*["']?(?:Basic|Token|Bearer)\s+\S+/i,
  /(?:\b|_)Bearer\s+[^\s"',;]+/i,
  /(?:\b|_)(?:Token|Basic)\s+[a-z0-9+/._~=-]{16,}/i,
  /(?:^|[^0-9a-f])[0-9a-f]{40}(?![0-9a-f])/i,
]
export const longToken = /\b[A-Za-z0-9_-]{32,}\b/g
export const KEY_SHAPED = [...SECRET_FORMATS, longToken]

export function scriptContainsSecret(value: string) {
  const text = value.normalize('NFKC')
  if (scriptFormats.some((re) => text.search(re) >= 0)) return true
  // Even a short Basic value can encode a complete user:password pair.
  for (const match of text.matchAll(/(?:\b|_)Basic\s+([A-Za-z0-9+/]+={0,2})/gi)) {
    try {
      if (atob(match[1]!).includes(':')) return true
    } catch {
      // An ordinary word need not be base64.
    }
  }
  return false
}
