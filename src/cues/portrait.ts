import { JPG } from 'image-size/types/jpg'
import { PNG } from 'image-size/types/png'
import { View } from 'image-size/types/view'
import { z } from 'zod'
import app from '../../app.json'
import type { Bitmap } from '../glasses/aperture'
import { PORTRAIT_H, PORTRAIT_W } from '../glasses/layout'
import { COMMONS, THUMB, UPLOAD, WIKIDATA } from '../providers'
import { limitedBody } from '../search'

export interface PortraitRequest {
  title: string
  lang: string
  signal: AbortSignal
}
export interface Credit {
  file: string
  author: string
  attribution: string
  source: string
  license: string
  terms: string
}
export interface Portrait {
  bitmap: Bitmap
  credit: Credit
}

export const nameSeparators = (s: string) =>
  s.replace(/([\p{Script=Katakana}ー])・(?=[\p{Script=Katakana}ー])/gu, '$1 ')
const key = (s: string) =>
  nameSeparators(s.normalize('NFKC'))
    .replace(/[\s_]+/gu, ' ')
    .trim()
    .replace(
      /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー])/gu,
      '$1',
    )
    .toLowerCase()
export function article(name: string, link: string, signal: AbortSignal): PortraitRequest | undefined {
  try {
    const u = new URL(link)
    const lang = /^https:\/\/([a-z]{2,3})\.wikipedia\.org$/.exec(u.origin)?.[1]
    if (!lang || u.username || u.password || u.search || u.hash || !u.pathname.startsWith('/wiki/')) return
    const title = decodeURIComponent(u.pathname.slice(6)).replaceAll('_', ' ')
    if (!/^[\p{L}\p{M} ・’'-]{2,80}$/u.test(title) || key(title) !== key(name)) return
    return { title, lang, signal }
  } catch {
    return
  }
}

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('portrait unavailable')
}
const statement = z.object({
  rank: z.enum(['preferred', 'normal', 'deprecated']),
  mainsnak: z.object({ datavalue: z.object({ value: z.unknown() }).optional() }),
})
function best(list: z.infer<typeof statement>[]) {
  const rank = list.some((s) => s.rank === 'preferred') ? 'preferred' : 'normal'
  return list.filter((s) => s.rank === rank).map((s) => s.mainsnak.datavalue?.value)
}
const entities = z.object({
  entities: z.record(
    z.string(),
    z.object({
      id: z.string().regex(/^Q\d+$/),
      type: z.literal('item'),
      sitelinks: z.record(z.string(), z.object({ title: z.string() })),
      labels: z.record(z.string(), z.object({ value: z.string() })),
    }),
  ),
})
async function fileFor(q: PortraitRequest, raw: unknown, signal: AbortSignal) {
  const list = Object.values(entities.parse(raw).entities)
  const person = list[0]
  requireValid(
    person &&
      list.length === 1 &&
      person.sitelinks[q.lang + 'wiki']?.title === q.title &&
      key(person.labels[q.lang]?.value ?? '') === key(q.title),
  )
  // Complete item claims (including references) can exceed the response cap.
  async function property(property: 'P31' | 'P18') {
    const raw = await api(WIKIDATA, { action: 'wbgetclaims', entity: person!.id, property }, signal)
    const claims = z.object({ claims: z.record(z.string(), z.array(statement)) }).parse(raw).claims
    return best(claims[property] ?? [])
  }
  const types = await property('P31')
  requireValid(types.length === 1 && z.object({ id: z.literal('Q5') }).safeParse(types[0]).success)
  const photos = await property('P18')
  const file = photos[0]
  requireValid(
    photos.length === 1 &&
      typeof file === 'string' &&
      file.length <= 220 &&
      !/[\p{C}/\\:#?%|[\]{}]/u.test(file) &&
      /\.(jpe?g|png)$/i.test(file),
  )
  return file
}

const field = z.object({ value: z.string().max(4096) })
const info = z.object({
  query: z.object({
    pages: z
      .array(
        z.object({
          title: z.string(),
          imagerepository: z.literal('local'),
          imageinfo: z
            .array(
              z.object({
                thumburl: z.string().max(2048),
                thumbwidth: z.number().int().min(20).max(160),
                thumbheight: z.number().int().min(20).max(480),
                thumbmime: z.enum(['image/jpeg', 'image/png']),
                extmetadata: z.object({
                  LicenseShortName: field,
                  LicenseUrl: field.optional(),
                  Artist: field.optional(),
                  Attribution: field.optional(),
                  Credit: field.optional(),
                  Restrictions: z.object({ value: z.union([z.literal(''), z.array(z.string()).length(0)]) }).optional(),
                }),
              }),
            )
            .length(1),
        }),
      )
      .length(1),
  }),
})
// An inert template is never attached to a page. Extract plain text only.
function creditText(html: string) {
  const template = document.createElement('template')
  template.innerHTML = html
  for (const node of template.content.querySelectorAll('*')) {
    requireValid(
      ['A', 'SPAN', 'DIV', 'B', 'BR', 'I', 'EM', 'STRONG', 'SMALL', 'P', 'SUP', 'BDI'].includes(node.tagName),
    )
    if (['DIV', 'P', 'BR'].includes(node.tagName)) node.after(' ')
  }
  const text = (template.content.textContent ?? '').replace(/\s+/gu, ' ').trim()
  requireValid(text.length <= 400 && !/\p{C}/u.test(text))
  return text
}
function commons(file: string, raw: unknown) {
  const page = info.parse(raw).query.pages[0]!
  requireValid(page.title === 'File:' + file)
  const image = page.imageinfo[0]!
  const meta = image.extmetadata
  const license = meta.LicenseShortName?.value ?? ''
  const version = /^CC (BY|BY-SA) (2\.0|2\.5|3\.0|4\.0)$/.exec(license)
  const terms = version
    ? 'https://creativecommons.org/licenses/' + version[1]!.toLowerCase() + '/' + version[2] + '/'
    : license === 'CC0'
      ? 'https://creativecommons.org/publicdomain/zero/1.0/'
      : ''
  const publicDomain = license === 'Public domain' && !meta.LicenseUrl
  const canonical = meta.LicenseUrl?.value
    .replace(/^http:/, 'https:')
    .replace(/\/deed\.[a-z_-]+$/i, '')
    .replace(/\/$/, '')
  requireValid(publicDomain || (terms && canonical === terms.slice(0, -1)))
  const custom = creditText(meta.Attribution?.value ?? '')
  const author = custom ? '' : creditText(meta.Artist?.value ?? '')
  requireValid(author || custom)
  const attribution = custom || creditText(meta.Credit?.value ?? '')
  const slug = file.replaceAll(' ', '_')
  const url = new URL(image.thumburl)
  const path = decodeURIComponent(url.pathname)
  const match = /^\/wikipedia\/commons\/thumb\/([a-f0-9])\/([a-f0-9]{2})\/([^/]+)\/(\d+)px-([^/]+)$/i.exec(path)
  requireValid(
    (url.origin === UPLOAD || url.origin === THUMB) &&
      !url.username &&
      !url.password &&
      (!url.search ||
        url.search === '?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail') &&
      !url.hash &&
      match &&
      match[2]?.startsWith(match[1]!) &&
      match[3] === slug &&
      match[5] === slug &&
      Number(match[4]) === image.thumbwidth,
  )
  return {
    image: { ...image, thumburl: url.origin + url.pathname },
    credit: {
      file,
      author,
      attribution,
      license,
      terms: publicDomain ? '' : terms,
      source: COMMONS + '/wiki/File:' + encodeURIComponent(slug),
    },
  }
}
async function get(url: string, signal: AbortSignal, api: boolean) {
  signal.throwIfAborted()
  const res = await fetch(url, {
    signal,
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    headers: api
      ? { 'Api-User-Agent': 'G2LiveCaptions/' + app.version + ' (https://github.com/OtaniTomoya/g2-live-captions)' }
      : {},
  })
  requireValid(res.ok)
  return res
}
async function api(origin: string, params: Record<string, string>, signal: AbortSignal) {
  const url =
    origin + '/w/api.php?' + new URLSearchParams({ ...params, origin: '*', format: 'json', formatversion: '2' })
  return limitedBody(await get(url, signal, true), signal).json()
}
async function bitmap(
  bytes: ArrayBuffer,
  mime: string,
  width: number,
  height: number,
  signal: AbortSignal,
): Promise<Bitmap> {
  const view = View.from(new Uint8Array(bytes))
  const codec = mime === 'image/jpeg' ? JPG : PNG
  requireValid(codec.validate(view))
  const size = codec.calculate(view)
  requireValid(size.width === width && size.height === height)
  signal.throwIfAborted()
  const decoded = await createImageBitmap(new Blob([bytes], { type: mime }))
  try {
    signal.throwIfAborted()
    requireValid(decoded.width === width && decoded.height === height)
    const canvas = document.createElement('canvas')
    const w = PORTRAIT_W,
      h = PORTRAIT_H
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    requireValid(ctx)
    const scale = Math.min(w / width, h / height)
    ctx.fillRect(0, 0, w, h)
    ctx.drawImage(decoded, (w - width * scale) / 2, (h - height * scale) / 2, width * scale, height * scale)
    const rgba = ctx.getImageData(0, 0, w, h).data
    const px = new Uint8Array(w * h)
    for (let i = 0; i < px.length; i++)
      px[i] = Math.round(0.299 * rgba[4 * i]! + 0.587 * rgba[4 * i + 1]! + 0.114 * rgba[4 * i + 2]!)
    return { w, h, px }
  } finally {
    decoded.close()
  }
}
export async function fetchPortrait(q: PortraitRequest, signal: AbortSignal): Promise<Portrait> {
  const entity = await api(
    WIKIDATA,
    {
      action: 'wbgetentities',
      sites: q.lang + 'wiki',
      titles: q.title,
      props: 'labels|sitelinks',
      languages: q.lang,
      sitefilter: q.lang + 'wiki',
      redirects: 'no',
    },
    signal,
  )
  const file = await fileFor(q, entity, signal)
  const raw = await api(
    COMMONS,
    {
      action: 'query',
      titles: 'File:' + file,
      prop: 'imageinfo',
      iiprop: 'url|thumbmime|extmetadata',
      iiurlwidth: '120',
      iiextmetadatafilter: 'Artist|Credit|Attribution|LicenseShortName|LicenseUrl|Restrictions',
    },
    signal,
  )
  const { image, credit } = commons(file, raw)
  const res = await get(image.thumburl, signal, false)
  requireValid(res.headers.get('content-type')?.split(';')[0] === image.thumbmime)
  const bytes = await limitedBody(res, signal, 256 * 1024).arrayBuffer()
  return { credit, bitmap: await bitmap(bytes, image.thumbmime, image.thumbwidth, image.thumbheight, signal) }
}
