export function envelopes<Config extends { SERVICE_ORIGIN: string; ENVELOPE_KEY: string }>(
  scope: string,
  clientId: (env: Config) => string,
) {
  const bytes = new TextEncoder()
  const encode = (value: Uint8Array) => btoa(String.fromCharCode(...value))
  function decode(value: string) {
    const data = Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
    if (encode(data) !== value) throw new Error()
    return data
  }
  async function cipher(env: Config, purpose: string, iv: Uint8Array<ArrayBuffer>) {
    const secret = decode(env.ENVELOPE_KEY)
    if (secret.length !== 32 || iv.length !== 12) throw new Error()
    const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt', 'decrypt'])
    const additionalData = bytes.encode(JSON.stringify(['v1', env.SERVICE_ORIGIN, clientId(env), scope, purpose]))
    return { key, algorithm: { name: 'AES-GCM', additionalData, iv } }
  }
  async function seal(env: Config, purpose: string, value: string) {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const { key, algorithm } = await cipher(env, purpose, iv)
    return encode(iv) + '.' + encode(new Uint8Array(await crypto.subtle.encrypt(algorithm, key, bytes.encode(value))))
  }
  async function open(env: Config, purpose: string, value: string) {
    const parts = value.split('.')
    if (parts.length !== 2) throw new Error()
    const { key, algorithm } = await cipher(env, purpose, decode(parts[0] ?? ''))
    return new TextDecoder().decode(await crypto.subtle.decrypt(algorithm, key, decode(parts[1] ?? '')))
  }

  return { seal, open }
}
