import type { Fetcher } from '@cloudflare/workers-types'

export async function guestAsset(req: Request, service: string, assets: Fetcher, headers: Headers) {
  const path = new URL(req.url).pathname
  if (
    req.method !== 'GET' ||
    req.url !== service + path ||
    req.headers.has('Authorization') ||
    req.headers.has('Cookie') ||
    !(path === '/join' || /^\/assets\/[a-zA-Z0-9_-]+\.(?:css|js)$/.test(path))
  )
    return new Response(null, { status: 404, headers })
  const asset = await assets.fetch(service + (path === '/join' ? '/' : path))
  if (asset.status !== 200) return new Response(null, { status: 404, headers })
  const type = asset.headers.get('Content-Type') ?? ''
  if (
    path === '/join'
      ? !type.startsWith('text/html')
      : path.endsWith('.css')
        ? !type.startsWith('text/css')
        : !type.includes('javascript')
  )
    return new Response(null, { status: 404, headers })
  headers.set('Content-Type', type)
  headers.set(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  )
  headers.set('Cross-Origin-Resource-Policy', 'same-origin')
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  return new Response(await asset.arrayBuffer(), { headers })
}
