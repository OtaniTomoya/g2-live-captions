export const SECRET_FORMATS: readonly RegExp[] = [
  /g2(?:qa|sc)_[A-Za-z0-9_-]{43}|g2qg_[a-f0-9]{32}/gi,
  /g2rm_[A-Za-z0-9_-]{43}/g,
  /\b(?:Bearer|Token|Basic)\s+[^\s"',;]+/gi,
  /\b(?:tvly|sk|pk|rk|gsk|xai|key|api[-_]?key)[-_][A-Za-z0-9_-]{8,}/gi,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /(?:[?&](?:key|token|api_key|access_token)=)[^&\s"']+/gi,
]
export const KEY_SHAPED = [...SECRET_FORMATS, /\b[A-Za-z0-9_-]{32,}\b/g]
