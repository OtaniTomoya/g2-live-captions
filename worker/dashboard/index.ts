// Stateless endpoint for the native Widget. Never parse, persist or echo request content.
export default {
  fetch(request: Request) {
    const url = new URL(request.url)
    if (url.protocol !== 'https:' || url.pathname !== '/dashboard' || url.search || url.hash)
      return new Response(null, { status: 404 })
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
    return Response.json(
      { notice: '端末保存時の内容' },
      { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
    )
  },
}
