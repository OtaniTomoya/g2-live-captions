export function unique(params: URLSearchParams) {
  if (new Set(params.keys()).size !== params.size) throw new Error()
  return Object.fromEntries(params)
}
export async function fields(req: Request, strictEncoding = false) {
  if (
    req.method !== 'POST' ||
    req.headers.get('Content-Type')?.split(';')[0] !== 'application/x-www-form-urlencoded' ||
    !req.body
  )
    throw new Error()
  const raw = await boundedText(req.body, 16384)
  // URLSearchParams alone silently substitutes U+FFFD for malformed escaped UTF-8.
  if (strictEncoding) decodeURIComponent(raw)
  return unique(new URLSearchParams(raw))
}
export async function boundedText(body: ReadableStream<Uint8Array>, limit: number, ignoreBOM = false) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM }).decode(await boundedBytes(body, limit))
}
export async function boundedBytes(body: ReadableStream<Uint8Array>, limit: number) {
  const reader = body.getReader()
  const buffer = new Uint8Array(limit)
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
  return buffer.subarray(0, n)
}
