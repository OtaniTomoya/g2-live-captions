const explicitFormats: readonly RegExp[] = [
  /g2(?:qa|sc)_[A-Za-z0-9_-]{43}|g2qg_[a-f0-9]{32}/gi,
  /g2rm_[A-Za-z0-9_-]{43}/g,
  /(?:\b|_)(?:tvly|sk|pk|rk|gsk|xai|key|api[-_]?key)[-_][A-Za-z0-9_-]{8,}/gi,
  /(?:\b|_)AIza[0-9A-Za-z_-]{20,}/g,
  /(?:[?&](?:key|token|api_key|access_token)=)[^&\s"']+/gi,
]
export const SECRET_FORMATS: readonly RegExp[] = [...explicitFormats, /\b(?:Bearer|Token|Basic)\s+[^\s"',;]+/gi]
// Prose can use "Basic" and "Token" as ordinary words. Accept them without
// a credential-shaped value, while still refusing even short auth headers.
export const SCRIPT_SECRET_FORMATS: readonly RegExp[] = [
  ...explicitFormats,
  /(?:\b|_)Authorization\s*:\s*(?:Basic|Token|Bearer)\s+\S+/i,
  /(?:\b|_)Bearer\s+[^\s"',;]+/i,
  /(?:\b|_)(?:Token|Basic)\s+[a-z0-9+/._~=-]{16,}/i,
  /(?:^|[^0-9a-f])[0-9a-f]{40}(?![0-9a-f])/i,
]
export const KEY_SHAPED = [...SECRET_FORMATS, /\b[A-Za-z0-9_-]{32,}\b/g]
