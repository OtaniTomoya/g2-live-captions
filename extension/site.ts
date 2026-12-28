export function service(value: string) {
  if (!URL.canParse(value)) return
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return
  const { hostname: host, pathname: path } = url
  if (
    host === 'docs.google.com' &&
    /^\/presentation\/(?:u\/\d+\/)?d\/(?:e\/)?[\w-]+\/(?:edit|preview|present|pub|embed|presenter)(?:\/|$)/.test(path)
  )
    return 'Google スライド'
  if (host === 'www.canva.com' && /^\/design\/[\w-]+\/(?:[\w-]+\/)?(?:edit|view|present)(?:\/|$)/.test(path))
    return 'Canva'
  if (
    (host === 'onedrive.live.com' || /^[a-z0-9-]+\.sharepoint\.com$/.test(host)) &&
    (/\/_layouts\/15\/Doc\.aspx$/i.test(path) || /^\/(?:edit|embed|view)\.aspx$/i.test(path)) &&
    [...url.searchParams].some(([k, v]) => /^(sourcedoc|resid|id)$/i.test(k) && v)
  )
    return 'PowerPoint'
  if (
    [...url.searchParams].some(([k, v]) => /^(sourcedoc|resid|id|wopisrc)$/i.test(k) && v) &&
    (host === 'powerpoint.office.com' || host === 'powerpoint.cloud.microsoft') &&
    /^\/.*(?:powerpointframe|powerpoint|presentation)\.aspx$/i.test(path)
  )
    return 'PowerPoint'
}
export function bindDeck(value: string) {
  const site = service(value)
  if (!site) throw Error()
  const original = new URL(value)
  const normalize = (url: URL) => {
    if (site === 'Google スライド' && /^#slide=id\.[\w-]+$/.test(url.hash)) url.hash = ''
    if (site === 'Canva' && /^#\d+$/.test(url.hash)) url.hash = ''
    return url.href
  }
  const id = normalize(original)
  let active = true
  return {
    site,
    revoke: () => {
      active = false
    },
    check(next: string) {
      if (!active || !URL.canParse(next) || normalize(new URL(next)) !== id) {
        active = false
        throw Error()
      }
    },
  }
}
