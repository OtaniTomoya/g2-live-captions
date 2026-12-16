// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/config'
import { article, fetchPortrait } from '../src/cues/portrait'
import type { Frame } from '../src/glasses/frame'
import { LensDriver } from '../src/lifecycle/lens'
import { allowedSearx, COMMONS, isAllowedOrigin, SEARXNG_ORIGINS, UPLOAD, WIKIDATA } from '../src/providers'

const title = 'Jane Example'
const link = 'https://en.wikipedia.org/wiki/Jane_Example'
const file = 'Example.png'
const thumburl = UPLOAD + '/wikipedia/commons/thumb/a/ab/Example.png/120px-Example.png'
const claim = (value: unknown) => ({ rank: 'normal', mainsnak: { datavalue: { value } } })
const value = (value: string) => ({ value })
const make = () => {
  const controller = new AbortController()
  const q = article(title, link, controller.signal)!
  const person = {
    id: 'Q123',
    type: 'item',
    labels: { en: value(title) },
    sitelinks: { enwiki: { title } },
    claims: { P31: [claim({ id: 'Q5' })], P18: [claim(file)] },
  }
  const extmetadata = {
    Artist: value('<a href="/wiki/Author">Example &amp; Co</a><br>Studio'),
    LicenseShortName: value('CC BY-SA 4.0'),
    LicenseUrl: value('https://creativecommons.org/licenses/by-sa/4.0/'),
  }
  const image = { thumburl, thumbwidth: 120, thumbheight: 150, thumbmime: 'image/png', extmetadata }
  const page = { title: 'File:' + file, imagerepository: 'local', imageinfo: [image] }
  const bytes = new Uint8Array(32)
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 120, 0, 0, 0, 150])
  const send = vi.fn(async (url: string, _options: RequestInit) => {
    if (url.startsWith(WIKIDATA)) {
      const p = new URL(url).searchParams
      if (p.get('action') === 'wbgetclaims') {
        const property = p.get('property') as 'P31' | 'P18'
        return Response.json({ claims: { [property]: person.claims[property] } })
      }
      const { claims, ...record } = person
      if (p.get('props')?.includes('claims')) return new Response(new Uint8Array(600000))
      return Response.json({ entities: { Q123: record } })
    }
    if (url.startsWith(COMMONS)) return Response.json({ query: { pages: [page] } })
    return new Response(bytes, { headers: { 'Content-Type': 'image/png' } })
  })
  vi.stubGlobal('fetch', send)
  const close = vi.fn()
  const decode = vi.fn(async () => ({ width: 120, height: 150, close }))
  vi.stubGlobal('createImageBitmap', decode)
  const drawImage = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage,
    fillRect: vi.fn(),
    getImageData: () => ({ data: new Uint8Array(32000).fill(100) }),
  } as unknown as CanvasRenderingContext2D)
  return { controller, q, person, page, image, bytes, send, close, decode, drawImage }
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
it.each([
  link + '?x',
  link + '#section',
  link + '_2',
  link.replace('en.', 'evil.en.'),
  link.replace('https', 'http'),
  link.replace('Jane', 'Other'),
  link.replace('en.', 'abc@en.'),
  link.replace('_', '%2F'),
])('rejects ambiguous or unrelated articles %s', (u) => {
  expect(article(title, u, new AbortController().signal)).toBeUndefined()
})
it('uses only the expected origins for an upload-host thumbnail and returns Gray8 with plain credit', async () => {
  const { q, send, close, drawImage } = make()
  const result = await fetchPortrait(q, q.signal)
  expect(result.credit).toMatchObject({
    file,
    author: 'Example & Co Studio',
    source: COMMONS + '/wiki/File:Example.png',
    license: 'CC BY-SA 4.0',
  })
  expect(result.bitmap.px).toEqual(new Uint8Array(8000).fill(100))
  expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 80, 100)
  expect(close).toHaveBeenCalledOnce()
  expect(send.mock.calls.map(([url]) => new URL(url).origin)).toEqual([WIKIDATA, WIKIDATA, WIKIDATA, COMMONS, UPLOAD])
  for (const [url, options] of send.mock.calls) {
    const origin = new URL(url).origin
    expect(options).toMatchObject({
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    })
    expect(new Headers(options.headers).has('authorization')).toBe(false)
    expect(isAllowedOrigin(origin, 'llm')).toBe(false)
    expect(isAllowedOrigin(origin, 'stt')).toBe(false)
    const set = SEARXNG_ORIGINS as Set<string>
    set.add(origin)
    try {
      expect(allowedSearx(origin)).toBe(false)
    } finally {
      set.delete(origin)
    }
  }
})
it.each([
  'label',
  'site',
  'missing',
  'multiple types',
  'original',
  'nonhuman',
  'duplicate',
  'file',
  'license',
  'html',
  'origin',
  'path',
  'query',
  'dimensions',
  'header',
  'huge',
  'cancel',
])('rejects %s before decode', async (reason) => {
  const { q, person, image, page, controller, decode, bytes, send } = make()
  switch (reason) {
    case 'label':
      person.labels.en.value = 'Someone Else'
      break
    case 'site':
      person.sitelinks.enwiki.title += ' (author)'
      break
    case 'missing':
      send.mockResolvedValueOnce(Response.json({ entities: { '-1': { missing: true } } }))
      break
    case 'multiple types':
      person.claims.P31.push(claim({ id: 'Q1' }))
      break
    case 'original':
      image.thumburl = UPLOAD + '/wikipedia/commons/a/ab/Example.png'
      break
    case 'nonhuman':
      person.claims.P31 = [claim({ id: 'Q1' })]
      break
    case 'duplicate':
      person.claims.P18.push(claim('Other.jpg'))
      break
    case 'file':
      page.title = 'File:Other.png'
      break
    case 'license':
      image.extmetadata.LicenseUrl.value = 'https://example.invalid/'
      break
    case 'html':
      image.extmetadata.Artist.value = '<img src="https://example.invalid/">'
      break
    case 'origin':
      image.thumburl = thumburl.replace(UPLOAD, 'https://example.invalid')
      break
    case 'path':
      image.thumburl = thumburl.replace('120px-Example', '120px-Other')
      break
    case 'query':
      image.thumburl += '?x'
      break
    case 'dimensions':
      image.thumbheight = 8000
      break
    case 'header':
      bytes[20] = 64
      break
    case 'huge':
      send.mockResolvedValueOnce(new Response(new Uint8Array(524289)))
      break
    case 'cancel':
      controller.abort()
      break
  }
  await expect(fetchPortrait(q, q.signal)).rejects.toBeDefined()
  expect(decode).not.toHaveBeenCalled()
  expect(send.mock.calls.length).toBe(
    reason === 'cancel'
      ? 0
      : reason === 'header'
        ? 5
        : ['label', 'site', 'huge', 'missing'].includes(reason)
          ? 1
          : ['nonhuman', 'multiple types'].includes(reason)
            ? 2
            : reason === 'duplicate'
              ? 3
              : 4,
  )
})
function display(q: ReturnType<typeof make>['q'], photosEnabled = () => true) {
  const frames: Frame[] = []
  const photoResult = vi.fn()
  const lens = new LensDriver({
    show: (f) => frames.push(f),
    display: () => DEFAULT_SETTINGS.display,
    onEffect: () => {},
    now: Date.now,
    photosEnabled,
    photoResult,
  })
  lens.live({ kind: 'session', modeName: '会話', sessionContext: '', actions: [] })
  lens.pushCue(
    {
      id: '1',
      type: 'named',
      label: '名前・ウェブ参照',
      text: '語'.repeat(50),
      trigger: title,
      streaming: false,
      kind: 'cue',
      portrait: q,
    },
    'on',
  )
  return { lens, frames, photoResult }
}
it('shows text immediately, then a portrait without replacing the cue, and removes it on revocation', async () => {
  const { controller, q } = make()
  const { frames, lens, photoResult } = display(q)
  try {
    const before = frames.at(-1)!
    expect(before.text.cue).toContain('名前')
    expect(before.images.portrait).toBeUndefined()
    await vi.waitFor(() => expect(photoResult).toHaveBeenCalledWith('1', expect.objectContaining({ file })))
    const shown = frames.at(-1)!
    expect(shown.text.cue).toBe(before.text.cue)
    expect(shown.images.portrait?.px.length).toBe(8000)
    expect(shown.layout.key).not.toBe(before.layout.key)
    controller.abort()
    expect(frames.at(-1)?.images.portrait).toBeUndefined()
  } finally {
    lens.dispose()
  }
})
it('drops delayed photos on dismissal and does not issue the next request', async () => {
  const { q, send } = make()
  const { lens, frames, photoResult } = display(q)
  try {
    lens.clearCues()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(send).toHaveBeenCalledOnce()
    expect(photoResult).not.toHaveBeenCalled()
    expect(frames.some((f) => f.images.portrait)).toBe(false)
  } finally {
    lens.dispose()
  }
})
it('accepts empty restrictions and retains the original Commons credit', async () => {
  const { image, q } = make()
  Object.assign(image.extmetadata, { Restrictions: { value: [] }, Credit: value('Example archive') })
  const { credit } = await fetchPortrait(q, q.signal)
  expect(credit.attribution).toBe('Example archive')
})
it('honors the requested attribution in place of Artist and Credit', async () => {
  const { image, q } = make()
  Object.assign(image.extmetadata, { Attribution: value('Example Foundation'), Credit: value('Example archive') })
  const { credit } = await fetchPortrait(q, q.signal)
  expect(credit.attribution).toBe('Example Foundation')
  expect(credit.author).toBe('')
})
it('skips files with nonempty reuse restrictions', async () => {
  const { image, q, send } = make()
  Object.assign(image.extmetadata, { Restrictions: { value: ['trademark'] } })
  await expect(fetchPortrait(q, q.signal)).rejects.toBeDefined()
  expect(send).toHaveBeenCalledTimes(4)
})
it('preserves word boundaries except between Japanese characters', () => {
  const s = new AbortController().signal
  expect(article('Ann Able', 'https://en.wikipedia.org/wiki/Anna_Ble', s)).toBeUndefined()
  expect(article('山田 太郎', 'https://ja.wikipedia.org/wiki/山田太郎', s)?.title).toBe('山田太郎')
})
it('only removes the affected image and warns the phone after a write failure', async () => {
  const { q } = make()
  const { lens, frames, photoResult } = display(q)
  try {
    await vi.waitFor(() => expect(photoResult).toHaveBeenCalledOnce())
    const bmp = frames.at(-1)!.images.portrait!
    lens.photoWriteFailed({ ...bmp })
    expect(frames.at(-1)!.images.portrait).toBe(bmp)
    lens.photoWriteFailed(bmp)
    expect(frames.at(-1)!.images.portrait).toBeUndefined()
    expect(frames.at(-1)!.text.cue).toContain('名前')
    expect(photoResult).toHaveBeenLastCalledWith('1', null)
  } finally {
    lens.dispose()
  }
})
it.each(['', '/deed.en', '/'])(
  'supports live thumbnail metadata without forwarding tracking parameters, license suffix %s',
  async (suffix) => {
    const { q, image, send } = make()
    image.thumburl =
      thumburl.replace(UPLOAD, 'https://thumb.wikimedia.org') +
      '?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail'
    image.extmetadata.LicenseUrl.value = 'https://creativecommons.org/licenses/by-sa/4.0' + suffix
    Object.assign(image.extmetadata, { Restrictions: value('') })
    await fetchPortrait(q, q.signal)
    expect(send.mock.calls[4]?.[0]).toBe(thumburl.replace(UPLOAD, 'https://thumb.wikimedia.org'))
  },
)
it('credits public domain files without inventing a license URL', async () => {
  const { q, image } = make()
  image.extmetadata.LicenseShortName.value = 'Public domain'
  Reflect.deleteProperty(image.extmetadata, 'LicenseUrl')
  expect((await fetchPortrait(q, q.signal)).credit).toMatchObject({
    license: 'Public domain',
    terms: '',
    author: 'Example & Co Studio',
  })
})
it('matches a Japanese katakana delimiter in a foreign name', () => {
  expect(
    article('ジェーン スミス', 'https://ja.wikipedia.org/wiki/ジェーン・スミス', new AbortController().signal)?.title,
  ).toBe('ジェーン・スミス')
  expect(
    article('トニーサンプル', 'https://ja.wikipedia.org/wiki/トニー・サンプル', new AbortController().signal)?.title,
  ).toBe('トニー・サンプル')
})
it('stops when the session pauses before the next stage', async () => {
  const { q, send } = make()
  let active = true
  const { lens, photoResult } = display(q, () => active)
  try {
    active = false
    lens.render()
    expect(send.mock.calls[0]?.[1].signal?.aborted).toBe(true)
    active = true
    lens.render()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(send).toHaveBeenCalledOnce()
    expect(photoResult).not.toHaveBeenCalled()
  } finally {
    lens.dispose()
  }
})
it('keeps the cue readable when the six-second deadline aborts a pending API call', async () => {
  const { q, send } = make()
  const deadline = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
  send.mockImplementationOnce(() => new Promise(() => {}))
  const { lens, photoResult, frames } = display(q)
  try {
    expect(timeout).toHaveBeenCalledWith(6000)
    deadline.abort()
    await vi.waitFor(() => expect(photoResult).toHaveBeenCalledWith('1', null))
    expect(frames.at(-1)?.text.cue).toContain('名前')
  } finally {
    lens.dispose()
  }
})
it.each(['history', 'lensMenu'])('shows no portrait in %s', async (screen) => {
  const { q } = make()
  const { lens, frames, photoResult } = display(q)
  try {
    await vi.waitFor(() => expect(photoResult).toHaveBeenCalledOnce())
    lens.setHistory([{ id: 1, label: '名前', text: '説明', trigger: title }])
    lens.input({ kind: screen === 'history' ? 'scrollDown' : 'longPress' })
    expect(lens.screen.kind).toBe(screen)
    expect(frames.at(-1)?.images.portrait).toBeUndefined()
  } finally {
    lens.dispose()
  }
})
it('rejects image payloads over 256 KiB before decoding', async () => {
  const { q, send, decode } = make()
  const original = send.getMockImplementation()!
  send.mockImplementation((url, opts) =>
    url.startsWith(UPLOAD)
      ? Promise.resolve(new Response(new Uint8Array(262145), { headers: { 'Content-Type': 'image/png' } }))
      : original(url, opts),
  )
  await expect(fetchPortrait(q, q.signal)).rejects.toBeDefined()
  expect(send).toHaveBeenCalledTimes(5)
  expect(decode).not.toHaveBeenCalled()
})

it('uses the single preferred file over other normal claims', async () => {
  const { q, person } = make()
  person.claims.P18[0]!.rank = 'preferred'
  person.claims.P18.push(claim('Other.png'))
  expect((await fetchPortrait(q, q.signal)).credit.file).toBe(file)
})
it('rejects a thumbnail response whose MIME differs from Commons metadata', async () => {
  const { q, send, bytes, decode } = make()
  const original = send.getMockImplementation()!
  send.mockImplementation((url, opts) =>
    url.startsWith(UPLOAD)
      ? Promise.resolve(new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } }))
      : original(url, opts),
  )
  await expect(fetchPortrait(q, q.signal)).rejects.toBeDefined()
  expect(decode).not.toHaveBeenCalled()
})
