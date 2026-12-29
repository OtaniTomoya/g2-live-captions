import { afterEach, expect, test, vi } from 'vitest'
import { briefKey, versionKey, widgetFiles, widgetPackage } from '../src/dashboard-package'
import {
  CALDAV_ORIGINS,
  caldavOrigin,
  DASHBOARD_ORIGINS,
  dashboardOrigin,
  dashboardSite,
  networkWhitelist,
} from '../src/providers'
import worker from '../worker/dashboard'

const site = 'https://dashboard.example.invalid'
const files = widgetFiles(site)
const manifest = files['widget/manifest.json']
afterEach(() => {
  vi.unstubAllGlobals()
  ;(DASHBOARD_ORIGINS as Set<string>).clear()
  ;(CALDAV_ORIGINS as Set<string>).clear()
})
test.each([
  'http://example.invalid',
  'https://api.openai.com',
  site + '/path',
  'https://user:password@example.invalid',
  'https://example.invalid:8443',
  'https://example.invalid?key=value',
  'https://www.googleapis.com',
])('rejects %s', (value) => {
  ;(DASHBOARD_ORIGINS as Set<string>).add(value)
  expect(dashboardSite()).toBeUndefined()
  expect(() => widgetPackage(dashboardSite(), DASHBOARD_ORIGINS.size)).toThrow()
})
test('requires one isolated HTTPS host even for personal builds', () => {
  vi.stubGlobal('origin', 'https://app.example.invalid')
  const sites = DASHBOARD_ORIGINS as Set<string>
  sites.add(site)
  expect(dashboardSite()).toBe(site)
  expect(dashboardOrigin()).toBe(site)
  expect(networkWhitelist()).toContain(site)
  vi.stubGlobal('origin', site)
  expect(dashboardOrigin()).toBeUndefined()
  vi.stubGlobal('origin', 'https://app.example.invalid')
  ;(CALDAV_ORIGINS as Set<string>).add(site)
  expect(dashboardSite()).toBeUndefined()
  expect(caldavOrigin()).toBeUndefined()
  ;(CALDAV_ORIGINS as Set<string>).clear()
  sites.add('https://other.example.invalid')
  expect(dashboardSite()).toBeUndefined()
})
test.each([undefined, site])('emits only the intended assets for %s', (value) => {
  const assets: Record<string, unknown> = {}
  const plugin = widgetPackage(value, value ? 1 : 0)
  const emit = plugin.generateBundle as (this: unknown) => void
  emit.call({
    emitFile: ({ fileName, source }: { fileName: string; source: string }) => {
      assets[fileName] = JSON.parse(source)
    },
  })
  expect(assets).toEqual(value ? files : {})
})
test('restricts the mapped POST to a fixed public version', () => {
  expect(manifest.data).toEqual({
    interval: 60,
    endpoint: site + '/dashboard',
    request: { method: 'POST', body: { format: { from: 'config.format' } } },
    responseMap: { notice: '$.notice' },
  })
  expect(briefKey).not.toBe(versionKey)
  expect(manifest.config.format).toEqual({
    required: true,
    type: 'string',
    source: { localStorage: versionKey },
    enum: ['1'],
  })
  expect(manifest.config.brief).toEqual({ required: true, type: 'string', source: { localStorage: briefKey } })
  expect(manifest.bindings.brief).toEqual({ from: 'config.brief' })
  expect(manifest).not.toHaveProperty('notify')
})
test.each(['card', 'expanded'] as const)('validates geometry and bindings of %s', (view) => {
  const layout = files['widget/layout.json'][view]
  expect(layout.containerTotalNum).toBe(layout.textObject.length)
  expect(layout.imageObject).toHaveLength(0)
  expect(layout.containerTotalNum).toBeLessThanOrEqual(8)
  expect(new Set(layout.textObject.map((c) => c.containerID)).size).toBe(layout.containerTotalNum)
  expect(layout.textObject.map((c) => c.containerName).sort()).toEqual(Object.keys(manifest.bindings).sort())
  let bottom = 0
  for (const box of layout.textObject) {
    expect(box.xPosition).toBeGreaterThanOrEqual(0)
    expect(box.xPosition + box.width).toBeLessThanOrEqual(view === 'card' ? 352 : 576)
    expect(box.yPosition).toBeGreaterThanOrEqual(bottom)
    expect(box.height % 28).toBe(0)
    bottom = box.yPosition + box.height
    expect(bottom).toBeLessThanOrEqual(288)
    const value =
      box.containerName === 'brief' ? manifest.defaultData.config.brief : manifest.defaultData.response.notice
    expect(new TextEncoder().encode(value).length).toBeLessThanOrEqual(32)
  }
})
test.each([
  ['POST', site + '/dashboard', 200],
  ['GET', site + '/dashboard', 405],
  ['POST', site + '/wrong', 404],
  ['POST', site + '/dashboard?key=invalid', 404],
  ['POST', 'http://dashboard.example.invalid/dashboard', 404],
] as const)('constant response %s %s', async (method, url, status) => {
  const req = new Request(url, {
    method,
    ...(method === 'POST' ? { body: JSON.stringify({ format: '1', ignored: '非表示' }) } : {}),
  })
  const res = worker.fetch(req)
  expect(res.status).toBe(status)
  expect(req.bodyUsed).toBe(false)
  if (status === 200) {
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(await res.json()).toEqual({ notice: '端末保存時の内容' })
  } else expect(await res.text()).toBe('')
})
