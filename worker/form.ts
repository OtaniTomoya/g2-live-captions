export function unique(params: URLSearchParams) {
  if (new Set(params.keys()).size !== params.size) throw new Error()
  return Object.fromEntries(params)
}
export async function fields(req: Request) {
  if (
    req.method !== 'POST' ||
    req.headers.get('Content-Type')?.split(';')[0] !== 'application/x-www-form-urlencoded' ||
    !req.body
  )
    throw new Error()
  const reader = req.body.getReader()
  const buffer = new Uint8Array(16384)
  let n = 0
  while (true) {
    const part = await reader.read()
    if (part.done) break
    if (n + part.value.length > buffer.length) {
      await reader.cancel()
      throw new Error()
    }
    buffer.set(part.value, n)
    n += part.value.length
  }
  return unique(new URLSearchParams(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, n))))
}
