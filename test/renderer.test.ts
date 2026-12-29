import {
  type CreateStartUpPageContainer,
  type ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  type RebuildPageContainer,
  StartUpPageCreateResult,
  type TextContainerUpgrade,
  validateEvenHubPageContainer,
} from '@evenrealities/even_hub_sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseSettings } from '../src/config'
import { apertureBitmap } from '../src/glasses/aperture'
import type { Frame } from '../src/glasses/frame'
import {
  CONTAINER_ID,
  captionsLayout,
  containerRef,
  endConfirmLayout,
  hubTaskLayout,
  LIMITS,
  pagedLayout,
  pausedLayout,
  sessionLayout,
  startLayout,
  type TextRole,
  taskColumnsLayout,
} from '../src/glasses/layout'
import { GlassesRenderer, type LensBridge, type LensChange, PageCreation } from '../src/glasses/renderer'

type Call =
  | { t: 'create'; p: CreateStartUpPageContainer; at: number }
  | { t: 'rebuild'; p: RebuildPageContainer; at: number }
  | { t: 'text'; p: TextContainerUpgrade; at: number }
  | { t: 'image'; p: ImageRawDataUpdate; at: number }

const isText = (c: Call): c is Extract<Call, { t: 'text' }> => c.t === 'text'

function fakeBridge(o: { createOk?: boolean[]; rebuildOk?: boolean[]; textOk?: boolean[]; delay?: number } = {}) {
  const calls: Call[] = []
  let active = 0
  let overlapDuringPage = false
  const wait = () => new Promise((r) => setTimeout(r, o.delay ?? 5))
  const bridge: LensBridge = {
    async createStartUpPageContainer(p) {
      calls.push({ t: 'create', p, at: Date.now() })
      if (active > 0) overlapDuringPage = true
      await wait()
      return (o.createOk?.shift() ?? true) ? StartUpPageCreateResult.success : StartUpPageCreateResult.invalid
    },
    async rebuildPageContainer(p) {
      calls.push({ t: 'rebuild', p, at: Date.now() })
      if (active > 0) overlapDuringPage = true
      await wait()
      return o.rebuildOk?.shift() ?? true
    },
    async textContainerUpgrade(p) {
      calls.push({ t: 'text', p, at: Date.now() })
      active++
      await wait()
      active--
      return o.textOk?.shift() ?? true
    },
    async updateImageRawData(p) {
      calls.push({ t: 'image', p, at: Date.now() })
      active++
      await wait()
      active--
      return ImageRawDataUpdateResult.success
    },
  }
  return { bridge, calls, overlap: () => overlapDuringPage }
}

const session = (cue: string, status = '● 認識中'): Frame => ({
  layout: sessionLayout({ cueWidth: 'wide', bodyLines: 3, statusWidth: 'wide', strip: true, captionWidth: 'wide' }),
  text: { cue, trigger: '', status, strip: '' },
  images: { aperture: apertureBitmap('silent') },
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('GlassesRenderer', () => {
  it('requires a fresh attempt when the wall clock moves before the start of a wait', async () => {
    const page = new PageCreation()
    const wait = page.wait(5000)
    vi.setSystemTime(-10)
    page.confirm()
    expect(await wait).toBe(false)
    expect(await page.wait(5000)).toBe(true)
  })

  it('checks each page deadline even when the webview defers timers during sleep', async () => {
    const page = new PageCreation()
    const first = page.wait(5000)
    vi.setSystemTime(1)
    const second = page.wait(5000)
    vi.setSystemTime(5001)
    page.confirm()
    expect(await first).toBe(false)
    expect(await second).toBe(true)
    expect(await page.wait(5000)).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('rejects a late create even if the wall clock was set back during the wait', async () => {
    const page = new PageCreation()
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(5200)
    try {
      const start = page.wait(5000)
      vi.setSystemTime(4000)
      page.confirm()
      expect(await start).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      clock.mockRestore()
    }
  })

  it('requires the right page for mic input and checks the retry status only on Start', async () => {
    const f = fakeBridge()
    const r = new GlassesRenderer(f.bridge)
    const prompt = (layout: Frame['layout'], status: string) =>
      r.show({ layout, text: { main: 'm', status }, images: {} })
    expect(r.promptReady('start')).toBe(false)
    prompt(startLayout(), '再試行')
    await vi.advanceTimersByTimeAsync(6)
    expect(r.promptReady('paused')).toBe(false)
    expect(r.promptReady('start')).toBe(true)
    prompt(startLayout(), '')
    expect(r.promptReady('start')).toBe(false)
    await vi.advanceTimersByTimeAsync(7)
    expect(r.promptReady('start')).toBe(true)
    prompt(pausedLayout(), '')
    expect(r.promptReady('paused')).toBe(false)
    await vi.advanceTimersByTimeAsync(6)
    prompt(pausedLayout(), '状態')
    expect(r.promptReady('paused')).toBe(true)
    r.invalidate()
    expect(r.promptReady('paused')).toBe(false)
    await vi.advanceTimersByTimeAsync(12)
    expect(r.promptReady('paused')).toBe(true)
    r.dispose()
    expect(r.promptReady('paused')).toBe(false)
  })

  it('blocks reader selection until the footer retry succeeds', async () => {
    const f = fakeBridge({ textOk: [false, false, true] })
    const r = new GlassesRenderer(f.bridge, { textIntervalMs: 0 })
    const show = (footer: string) =>
      r.show({ layout: pagedLayout('reader'), text: { main: '同名', footer }, images: {} })
    show('1/2')
    await vi.advanceTimersByTimeAsync(6)
    expect(r.promptReady('reader')).toBe(true)
    show('2/2')
    await vi.advanceTimersByTimeAsync(14)
    expect(r.promptReady('reader')).toBe(false)
    show('2/2')
    await vi.advanceTimersByTimeAsync(7)
    expect(r.promptReady('reader')).toBe(true)
    r.dispose()
  })
  it('recognizes only an acknowledged End prompt and ignores unrelated status writes', async () => {
    const f = fakeBridge({ textOk: [false, false, true] })
    const r = new GlassesRenderer(f.bridge, { textIntervalMs: 0 })
    const prompt = (main: string, status = '') =>
      r.show({ layout: endConfirmLayout(), text: { main, status }, images: {} })
    prompt('a')
    expect(r.promptReady('endConfirm')).toBe(false)
    await vi.advanceTimersByTimeAsync(6)
    expect(r.promptReady('endConfirm')).toBe(true)
    prompt('b')
    expect(r.promptReady('endConfirm')).toBe(false)
    await vi.advanceTimersByTimeAsync(14)
    expect(r.promptReady('endConfirm')).toBe(false)
    prompt('b')
    await vi.advanceTimersByTimeAsync(7)
    expect(r.promptReady('endConfirm')).toBe(true)
    prompt('b', '状態')
    expect(r.promptReady('endConfirm')).toBe(true)
    r.invalidate()
    expect(r.promptReady('endConfirm')).toBe(false)
    await vi.advanceTimersByTimeAsync(12)
    expect(r.promptReady('endConfirm')).toBe(true)
    r.show(session('会話'))
    expect(r.promptReady('endConfirm')).toBe(false)
    r.dispose()
  })

  it('creates the start-up page once, then only paced upgrades for content changes', async () => {
    const f = fakeBridge()
    const r = new GlassesRenderer(f.bridge)
    let created = false
    void r.whenCreated().then(() => {
      created = true
    })
    r.show(session('a'))
    await vi.advanceTimersByTimeAsync(10)
    expect(created).toBe(true)
    expect(f.calls[0]?.t).toBe('create')
    const p = (f.calls[0] as { p: CreateStartUpPageContainer }).p
    expect(validateEvenHubPageContainer(p)).toEqual({ valid: true })
    for (let i = 0; i < 10; i++) {
      r.show(session(`cue ${i}`))
      await vi.advanceTimersByTimeAsync(30)
    }
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.calls.filter((c) => c.t === 'create')).toHaveLength(1)
    expect(f.calls.filter((c) => c.t === 'rebuild')).toHaveLength(0)
    const cueWrites = f.calls.filter(isText).filter((c) => c.p.containerID === CONTAINER_ID.cue)
    expect(cueWrites.at(-1)?.p.content).toBe('cue 9')
    for (let i = 1; i < cueWrites.length; i++)
      expect((cueWrites[i] as Call).at - (cueWrites[i - 1] as Call).at).toBeGreaterThanOrEqual(150)
    expect(cueWrites.length).toBeLessThan(10)
    // status unchanged → never re-sent; textColor omitted on upgrade (keeps brightness)
    expect(f.calls.filter(isText).filter((c) => c.p.containerID === CONTAINER_ID.status)).toHaveLength(0)
    for (const c of cueWrites) expect(c.p.textColor).toBeUndefined()
    r.dispose()
  })

  it('a page change requested from whenCreated().then is not stranded', async () => {
    const f = fakeBridge()
    const r = new GlassesRenderer(f.bridge)
    const start: Frame = { layout: startLayout(), text: { main: 'm' }, images: {} }
    void r.whenCreated().then(() => r.show(session('x')))
    r.show(start)
    await vi.advanceTimersByTimeAsync(500)
    expect(f.calls.filter((c) => c.t === 'create')).toHaveLength(1)
    expect(f.calls.filter((c) => c.t === 'rebuild')).toHaveLength(1)
    r.dispose()
  })

  it('images are sent after create/rebuild (never part of the payload) and paced ≤ 4/s', async () => {
    const f = fakeBridge()
    const r = new GlassesRenderer(f.bridge)
    r.show(session('a'))
    await vi.advanceTimersByTimeAsync(2000)
    const imgs = f.calls.filter((c) => c.t === 'image')
    expect(imgs.map((c) => c.t === 'image' && c.p.containerID).sort()).toEqual(
      [CONTAINER_ID.aperture, CONTAINER_ID.icon].sort(),
    )
    expect((imgs[1] as Call).at - (imgs[0] as Call).at).toBeGreaterThanOrEqual(250)
    const ap = imgs.find((c) => c.t === 'image' && c.p.containerID === CONTAINER_ID.aperture)
    expect(ap?.t === 'image' && (ap.p.imageData as number[]).length).toBe(28 * 28)
    r.dispose()
  })

  it('layout change → rebuild with no upgrade in flight; stale roles not written', async () => {
    const f = fakeBridge({ delay: 40 })
    const r = new GlassesRenderer(f.bridge)
    r.show(session('a'))
    await vi.advanceTimersByTimeAsync(100)
    r.show(session('b'))
    await vi.advanceTimersByTimeAsync(1)
    r.show({
      layout: captionsLayout('wide'),
      text: { captions: 'こんにちは', status: 'x' },
      images: { aperture: apertureBitmap('speech') },
    })
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.overlap()).toBe(false)
    const reb = f.calls.findIndex((c) => c.t === 'rebuild')
    expect(reb).toBeGreaterThan(0)
    const after = f.calls.slice(reb + 1)
    expect(after.some((c) => c.t === 'text' && c.p.containerID === CONTAINER_ID.cue)).toBe(false)
    const rp = (f.calls[reb] as { p: RebuildPageContainer }).p
    expect(rp.textObject?.find((t) => t.containerID === CONTAINER_ID.captions)?.content).toBe('こんにちは')
    // content already in the rebuild payload is not re-sent
    expect(after.some((c) => c.t === 'text')).toBe(false)
    expect(after.some((c) => c.t === 'image')).toBe(true)
    r.dispose()
  })

  it('over-budget content: rebuild carries ≤ 1000 chars, the full text follows by upgrade', async () => {
    const f = fakeBridge()
    const r = new GlassesRenderer(f.bridge)
    const long = Array.from({ length: 40 }, (_, i) => `${i} ${'w'.repeat(40)}`).join('\n')
    r.show({ layout: captionsLayout('wide'), text: { captions: long, status: 's' }, images: {} })
    await vi.advanceTimersByTimeAsync(2000)
    const create = (f.calls[0] as { p: CreateStartUpPageContainer }).p
    const total = (create.textObject ?? []).reduce((n, t) => n + (t.content ?? '').length, 0)
    expect(total).toBeLessThanOrEqual(LIMITS.createChars)
    const up = f.calls.find((c) => c.t === 'text' && c.p.containerID === CONTAINER_ID.captions)
    expect(up?.t === 'text' && up.p.content?.length).toBeLessThanOrEqual(LIMITS.upgradeChars)
    expect(up?.t === 'text' && up.p.content?.endsWith(`39 ${'w'.repeat(40)}`)).toBe(true)
    r.dispose()
  })

  it('page failure: retried once at once, then reported, then retried with backoff and recovers', async () => {
    const errors: string[] = []
    const recovered: string[] = []
    const f = fakeBridge({ createOk: [false, false, true] })
    const r = new GlassesRenderer(f.bridge, { onError: (t) => errors.push(t), onRecover: (t) => recovered.push(t) })
    r.show({ layout: startLayout(), text: { main: 'm' }, images: {} })
    await vi.advanceTimersByTimeAsync(50)
    expect(f.calls.filter((c) => c.t === 'create')).toHaveLength(2)
    expect(errors).toEqual(['page'])
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.calls.filter((c) => c.t === 'create')).toHaveLength(3)
    expect(r.isCreated).toBe(true)
    expect(recovered).toEqual(['page'])
    r.dispose()
  })

  it('page backoff retries with the latest frame while new frames keep arriving', async () => {
    const f = fakeBridge({ createOk: [false, false, true] })
    const r = new GlassesRenderer(f.bridge)
    let n = 0
    const timer = setInterval(() => r.show({ layout: startLayout(), text: { main: `m${n++}` }, images: {} }), 25)
    r.show({ layout: startLayout(), text: { main: 'm' }, images: {} })
    await vi.advanceTimersByTimeAsync(3000)
    clearInterval(timer)
    expect(f.calls.filter((c) => c.t === 'create')).toHaveLength(3)
    expect(r.isCreated).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    const last = f.calls.filter(isText).at(-1)
    expect(last?.p.content).toBe(`m${n - 1}`)
    r.dispose()
  })

  it('failed text write twice → onError(role)', async () => {
    const errors: string[] = []
    const f = fakeBridge({ textOk: [false, false] })
    const r = new GlassesRenderer(f.bridge, { onError: (t) => errors.push(t) })
    r.show(session('a'))
    await vi.advanceTimersByTimeAsync(100)
    r.show(session('b'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(errors).toEqual(['cue'])
    r.dispose()
  })

  it('hasFailedWrites stays true until every failed target recovers', async () => {
    const failing = new Set(['cue', 'status'])
    const f = fakeBridge()
    const bridge: LensBridge = {
      ...f.bridge,
      async textContainerUpgrade(p) {
        await new Promise((r) => setTimeout(r, 5))
        return ![...failing].some((role) => p.containerName === containerRef(role as TextRole).containerName)
      },
    }
    const errors: string[] = []
    const recovered: string[] = []
    const r = new GlassesRenderer(bridge, { onError: (t) => errors.push(t), onRecover: (t) => recovered.push(t) })
    r.show(session('a', 's0'))
    await vi.advanceTimersByTimeAsync(100)
    r.show(session('b', 's1'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(errors.sort()).toEqual(['cue', 'status'])
    expect(r.hasFailedWrites).toBe(true)
    failing.delete('cue')
    r.show(session('c', 's2'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(recovered).toEqual(['cue'])
    expect(r.hasFailedWrites).toBe(true)
    failing.clear()
    r.show(session('d', 's3'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(recovered).toEqual(['cue', 'status'])
    expect(r.hasFailedWrites).toBe(false)
    r.dispose()
  })

  it('a failed target that leaves the page after a rebuild no longer counts as failed', async () => {
    const f = fakeBridge({ textOk: [false, false] })
    const recovered: string[] = []
    const r = new GlassesRenderer(f.bridge, { onRecover: (t) => recovered.push(t) })
    r.show(session('a'))
    await vi.advanceTimersByTimeAsync(100)
    r.show(session('b'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(r.hasFailedWrites).toBe(true)
    r.show({ layout: startLayout(), text: { main: 'm' }, images: {} })
    await vi.advanceTimersByTimeAsync(2000)
    expect(recovered).toEqual(['cue'])
    expect(r.hasFailedWrites).toBe(false)
    r.dispose()
  })

  it('dispose stops all writes and timers', async () => {
    const f = fakeBridge()
    const r = new GlassesRenderer(f.bridge)
    r.show(session('a'))
    await vi.advanceTimersByTimeAsync(100)
    r.show(session('b'))
    r.dispose()
    const n = f.calls.length
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.calls.length).toBe(n)
    r.show(session('c'))
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.calls.length).toBe(n)
  })
  it('only a real replacement cuts short the old page backoff on a quick return', async () => {
    const f = fakeBridge({ rebuildOk: [false, false, true] })
    let notify!: (change: LensChange) => void
    const r = new GlassesRenderer({
      ...f.bridge,
      onLensChange: (cb) => {
        notify = cb
        return () => {}
      },
    })
    r.show(session('a'))
    await vi.advanceTimersByTimeAsync(100)
    r.show({ layout: startLayout(), text: { main: '開始', status: '' }, images: {} })
    await vi.advanceTimersByTimeAsync(100)
    expect(r.hasFailedWrites).toBe(true)
    notify('released')
    notify('owned')
    await vi.advanceTimersByTimeAsync(100)
    expect(f.calls.filter((c) => c.t === 'rebuild')).toHaveLength(2)
    expect(r.hasFailedWrites).toBe(true)
    notify('replaced')
    await vi.advanceTimersByTimeAsync(100)
    expect(r.promptReady('start')).toBe(true)
    await vi.advanceTimersByTimeAsync(1500)
    expect(f.calls.filter((c) => c.t === 'rebuild')).toHaveLength(3)
    r.dispose()
  })

  it('pauses old image retries and starts a new failure count after a real replacement', async () => {
    const f = fakeBridge()
    let notify!: (change: LensChange) => void
    const image = vi
      .spyOn(f.bridge, 'updateImageRawData')
      .mockRejectedValueOnce(new Error('old'))
      .mockRejectedValueOnce(new Error('new'))
    const onError = vi.fn()
    const r = new GlassesRenderer(
      {
        ...f.bridge,
        onLensChange: (cb) => {
          notify = cb
          return () => {}
        },
      },
      { onError },
    )
    r.show({ layout: pausedLayout(), text: { main: '一時停止' }, images: { aperture: apertureBitmap('paused') } })
    await vi.advanceTimersByTimeAsync(100)
    expect(image).toHaveBeenCalledTimes(1)
    notify('released')
    await vi.advanceTimersByTimeAsync(500)
    expect(image).toHaveBeenCalledTimes(1)
    notify('replaced')
    notify('owned')
    await vi.advanceTimersByTimeAsync(600)
    expect(image).toHaveBeenCalledTimes(3)
    expect(onError).not.toHaveBeenCalled()
    r.dispose()
  })

  it('invalidate (lens owner changed, SPEC §17.4) redraws the whole page, also when it lands mid-send', async () => {
    const f = fakeBridge()
    let owned = () => {}
    const bridge: LensBridge = {
      ...f.bridge,
      onLensChange: (cb) => {
        owned = () => cb('owned')
        return () => {}
      },
    }
    const r = new GlassesRenderer(bridge)
    r.show(session('a'))
    await vi.advanceTimersByTimeAsync(100)
    expect(f.calls.filter((c) => c.t === 'create' || c.t === 'rebuild').map((c) => c.t)).toEqual(['create'])
    owned()
    await vi.advanceTimersByTimeAsync(100)
    expect(f.calls.filter((c) => c.t === 'rebuild')).toHaveLength(1)
    // Invalidated while the rebuild is in flight: that page no longer counts, it is sent again.
    owned()
    await vi.advanceTimersByTimeAsync(1)
    owned()
    await vi.advanceTimersByTimeAsync(100)
    expect(f.calls.filter((c) => c.t === 'rebuild')).toHaveLength(3)
    r.dispose()
  })
})
it.each(['page', 'image'])('falls back to live captions when portrait %s writes fail', async (reason) => {
  const { bridge, calls } = fakeBridge({ rebuildOk: reason === 'page' ? [false, false, true] : [] })
  const bitmap = { w: 80, h: 100, px: new Uint8Array(8000) }
  const fallback = vi.fn(() => renderer.show({ ...session('説明'), text: { cue: '説明', strip: '字幕を継続' } }))
  const renderer = new GlassesRenderer(bridge, { onPortraitFailure: fallback })
  if (reason === 'image')
    bridge.updateImageRawData = async (p) =>
      p.containerID === CONTAINER_ID.portrait ? ImageRawDataUpdateResult.sendFailed : ImageRawDataUpdateResult.success
  try {
    renderer.show(session('先'))
    await vi.advanceTimersByTimeAsync(600)
    renderer.show({
      layout: sessionLayout({
        cueWidth: 'wide',
        bodyLines: 3,
        statusWidth: 'wide',
        strip: true,
        captionWidth: 'wide',
        portraitId: 'one',
      }),
      images: { portrait: bitmap },
      text: { cue: '説明' },
    })
    await vi.advanceTimersByTimeAsync(3000)
    expect(fallback).toHaveBeenCalledWith(bitmap)
    const pages = calls.filter((c) => c.t === 'rebuild')
    expect(JSON.stringify(pages.at(-1))).toContain('字幕を継続')
    expect(renderer.hasFailedWrites).toBe(false)
  } finally {
    renderer.dispose()
  }
})

it('reports a failed replacement portrait even if the previous failure arrived too late for fallback', async () => {
  const { bridge } = fakeBridge()
  const fallback = vi.fn()
  const renderer = new GlassesRenderer(bridge, { onPortraitFailure: fallback })
  bridge.updateImageRawData = async (p) =>
    p.containerID === CONTAINER_ID.portrait ? ImageRawDataUpdateResult.sendFailed : ImageRawDataUpdateResult.success
  try {
    for (const portraitId of ['one', 'two']) {
      const bitmap = { w: 80, h: 100, px: new Uint8Array(8000) }
      renderer.show({
        layout: sessionLayout({
          cueWidth: 'wide',
          bodyLines: 3,
          statusWidth: 'wide',
          strip: true,
          captionWidth: 'wide',
          portraitId,
        }),
        images: { portrait: bitmap },
        text: { cue: '説明' },
      })
      await vi.advanceTimersByTimeAsync(3000)
      expect(fallback).toHaveBeenCalledOnce()
      expect(fallback.mock.calls[0]?.[0]).toBe(bitmap)
      fallback.mockClear()
    }
  } finally {
    renderer.dispose()
  }
})

it('gives a new portrait its own page retry after an unrelated rebuild failure', async () => {
  const { bridge, calls } = fakeBridge({ rebuildOk: [false, false, true] })
  const fallback = vi.fn()
  const renderer = new GlassesRenderer(bridge, { onPortraitFailure: fallback })
  try {
    renderer.show(session('先'))
    await vi.advanceTimersByTimeAsync(600)
    renderer.show({ layout: pausedLayout(), text: { main: '一時停止' }, images: {} })
    await vi.advanceTimersByTimeAsync(1)
    expect(calls.at(-1)?.t).toBe('rebuild')
    renderer.show({
      layout: sessionLayout({
        cueWidth: 'wide',
        bodyLines: 3,
        statusWidth: 'wide',
        strip: true,
        captionWidth: 'wide',
        portraitId: 'next',
      }),
      images: { portrait: { w: 80, h: 100, px: new Uint8Array(8000) } },
      text: { cue: '説明' },
    })
    await vi.advanceTimersByTimeAsync(3000)
    expect(fallback).not.toHaveBeenCalled()
    expect(calls.some((c) => c.t === 'image' && c.p.containerID === CONTAINER_ID.portrait)).toBe(true)
  } finally {
    renderer.dispose()
  }
})

import { calendarColumns, gridLayout } from '../src/glasses/layout'

it('§98 waits for the selected column even if the calendar summary did not change', async () => {
  const f = fakeBridge({ delay: 30 })
  const renderer = new GlassesRenderer(f.bridge)
  const layout = gridLayout('month0')
  const show = (selected: string) =>
    renderer.show({
      layout,
      text: { main: '今月', ...Object.fromEntries(calendarColumns.map((c) => [c, c === selected ? '●1' : '1'])) },
      images: {},
    })
  show('dow0')
  await vi.advanceTimersByTimeAsync(500)
  expect(renderer.promptReady('start')).toBe(true)
  show('dow1')
  expect(renderer.promptReady('start')).toBe(false)
  await vi.advanceTimersByTimeAsync(500)
  expect(renderer.promptReady('start')).toBe(true)
  expect(f.calls.filter(isText)).toHaveLength(2)
  renderer.dispose()
})

describe('§101 reminder delivery', () => {
  const label = '通知 09:00　提出を確認'
  const yes = () => true
  it('requires the active page and a stable status, restores the status and preserves capture', async () => {
    const { bridge, calls } = fakeBridge()
    let owner: (change: LensChange) => void = () => {}
    const r = new GlassesRenderer({
      ...bridge,
      onLensChange: (cb) => {
        owner = cb
        return () => {}
      },
    })
    r.show(session('内容'))
    await vi.advanceTimersByTimeAsync(100)
    const ack = () => r.reminder('a', label, yes)
    expect(ack()).toBe(false)
    await vi.advanceTimersByTimeAsync(3900)
    expect(ack()).toBe(false)
    expect(calls.filter(isText).at(-1)?.p.content).toBe('● 認識中　' + label)
    owner('released')
    await vi.advanceTimersByTimeAsync(5000)
    expect(ack()).toBe(false)
    owner('owned')
    expect(ack()).toBe(false)
    await vi.advanceTimersByTimeAsync(4100)
    expect(ack()).toBe(true)
    expect(r.reminder('b', label, yes)).toBe(false)
    r.reminder('', '', yes)
    await vi.advanceTimersByTimeAsync(500)
    expect(calls.filter(isText).at(-1)?.p.content).toBe('● 認識中')
    r.dispose()
  })
  it('§248 waits for the list highlight and never accepts its masked replacement', async () => {
    const { bridge } = fakeBridge({ delay: 100 })
    const settings = parseSettings('')
    settings.search.tavily.apiKey = 'secretword'
    const renderer = new GlassesRenderer(bridge, { settings: () => settings })
    const show = (trigger: string) =>
      renderer.show({
        layout: taskColumnsLayout(),
        positionRequired: true,
        text: { main: 'タップで開く', footer: '全リスト', status: '', trigger },
        images: {},
      })
    show('● 自宅')
    await vi.advanceTimersByTimeAsync(1500)
    expect(renderer.promptReady('start')).toBe(true)
    show('● 仕事')
    await vi.advanceTimersByTimeAsync(20)
    expect(renderer.promptReady('start')).toBe(false)
    await vi.advanceTimersByTimeAsync(1500)
    expect(renderer.promptReady('start')).toBe(true)
    show('secret word')
    await vi.advanceTimersByTimeAsync(1500)
    expect(renderer.promptReady('start')).toBe(false)
    renderer.dispose()
  })
  it.each(['main', 'footer', 'status'] as const)('§118 never confirms a masked %s in the Ask editor', async (role) => {
    const { bridge } = fakeBridge()
    const settings = parseSettings('')
    settings.search.tavily.apiKey = 'secretword'
    const r = new GlassesRenderer(bridge, { settings: () => settings })
    const clean = { main: 'hello', footer: '質問', status: 'タップ 送信' }
    const display = (text: typeof clean) =>
      r.show({ layout: hubTaskLayout(), positionRequired: true, text, images: {} })
    display({ ...clean, [role]: 'secret word' })
    await vi.advanceTimersByTimeAsync(1500)
    expect(r.promptReady('start', 180)).toBe(false)
    display(clean)
    await vi.advanceTimersByTimeAsync(1500)
    expect(r.promptReady('start', 180)).toBe(true)
    r.dispose()
  })
  it('§109 does not acknowledge a masked notice', async () => {
    const { bridge } = fakeBridge()
    const settings = parseSettings('')
    settings.search.tavily.apiKey = 'shlvmshlvm'
    const r = new GlassesRenderer(bridge, { settings: () => settings })
    r.show(session('内容'))
    await vi.advanceTimersByTimeAsync(200)
    const check = () => r.reminder('id', '通知 09:00　shlvmshlvm', yes)
    check()
    await vi.advanceTimersByTimeAsync(5000)
    expect(check()).toBe(false)
    r.dispose()
  })
  it('does not acknowledge failed writes, blank screens or displaced warnings', async () => {
    const { bridge, calls } = fakeBridge({ textOk: [false, false] })
    const r = new GlassesRenderer(bridge, { settings: () => parseSettings('') })
    r.show(session('内容'))
    await vi.advanceTimersByTimeAsync(200)
    const check = () => r.reminder('a', label, yes)
    check()
    await vi.advanceTimersByTimeAsync(5000)
    expect(check()).toBe(false)
    const warning = '要確認'.repeat(9)
    r.show(session('内容', warning))
    await vi.advanceTimersByTimeAsync(5000)
    expect(check()).toBe(false)
    expect(calls.filter(isText).at(-1)?.p.content).toBe(warning)
    r.show({ layout: startLayout(), text: { main: '', status: '' }, images: {} })
    await vi.advanceTimersByTimeAsync(5000)
    expect(check()).toBe(false)
    r.dispose()
  })
})
