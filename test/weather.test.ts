import { afterEach, expect, it, vi } from 'vitest'
import { parseSettings, withoutKeys } from '../src/config'
import { weatherBitmap } from '../src/glasses/aperture'
import { hubLayout, roleInnerWidth } from '../src/glasses/layout'
import { fitLine, sanitizeGlyphs } from '../src/glasses/text'
import { FORECAST, GEOCODING, isAllowedOrigin } from '../src/providers'
import { findCities, type Region, validPlace, Weather } from '../src/weather'

const region: Region = { label: '試験市', consent: true, latitude: 12.34, longitude: -45.67, fahrenheit: false }
const minute = 60000
const start = 1700000000000
function response(time = start, weather_code = 0) {
  return Response.json({
    current_units: { time: 'unixtime', temperature_2m: '°C', weather_code: 'wmo code' },
    current: { time: time / 1000, temperature_2m: 10.2, is_day: 1, weather_code },
  })
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
it('requires a valid opt-in and strips it from diagnostics', () => {
  const decode = (weather: unknown) => parseSettings(JSON.stringify({ weather }))
  for (const value of [
    undefined,
    {},
    { ...region, consent: false },
    { ...region, latitude: -91 },
    { ...region, label: '' },
  ]) {
    expect(decode(value).weather).toBeNull()
  }
  expect(decode(region).weather).toEqual(region)
  expect(withoutKeys(decode(region)).weather).toBeNull()
  for (const origin of [GEOCODING, FORECAST])
    for (const kind of ['stt', 'llm'] as const) expect(isAllowedOrigin(origin, kind)).toBe(false)
})
it('queries only by explicit place name, rounds coordinates and distinguishes namesakes', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ generationtime_ms: 1 }))
    .mockResolvedValueOnce(
      Response.json({
        generationtime_ms: 1,
        results: ['甲', '乙'].map((country) => ({
          name: '市',
          country,
          admin1: '州',
          latitude: 12.341,
          longitude: -45.668,
        })),
      }),
    )
  vi.stubGlobal('fetch', send)
  const s = parseSettings('')
  s.llmProviders[0]!.endpoint.apiKey = 'SyntheticSecret'
  for (const term of ['SyntheticSecret', 'x.com', '@name', '一', '0'.repeat(20)])
    expect(validPlace(term, s)).toBe(false)
  const job = new AbortController()
  await expect(findCities('試験', { ...s, privateMode: true }, job.signal)).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
  expect(await findCities('試験', s, job.signal)).toEqual([])
  expect(await findCities('試験', s, job.signal)).toEqual(
    ['甲', '乙'].map((c) => ({ label: c + '・州・市', latitude: 12.34, longitude: -45.67 })),
  )
  expect(send.mock.calls[0]?.[0]).toBe(
    GEOCODING + '/v1/search?name=' + encodeURIComponent('試験') + '&language=ja&count=8',
  )
})
it('reuses the reading across sleep and unit changes, marks failed updates and expires it', async () => {
  let t = 0
  vi.spyOn(performance, 'now').mockImplementation(() => t)
  const send = vi
    .fn()
    .mockResolvedValueOnce(response())
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '3600' } }))
    .mockResolvedValueOnce(response(start + 91 * minute, 95))
  vi.stubGlobal('fetch', send)
  const redraw = vi.fn()
  const w = new Weather(redraw, () => start + t)
  expect(w.show(region).text).toBe('天気…')
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledTimes(1))
  expect(send.mock.calls[0]?.[0]).toBe(
    FORECAST +
      '/v1/forecast?latitude=12.34&longitude=-45.67&current=temperature_2m%2Cweather_code%2Cis_day&timeformat=unixtime',
  )
  expect(send.mock.calls[0]?.[1]).toMatchObject({
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
  })
  expect(w.show(region)).toEqual({ text: '10°C', icon: 'sun' })
  w.stop()
  expect(w.show({ ...region, fahrenheit: true }).text).toBe('50°F')
  expect(send).toHaveBeenCalledTimes(1)
  t = 30 * minute
  w.show(region)
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledTimes(2))
  expect(w.show(region).text).toBe('!10°C')
  t = 61 * minute
  expect(w.show(region).text).toBe('天気失敗')
  expect(send).toHaveBeenCalledTimes(2)
  t = 91 * minute
  w.show(region)
  await vi.waitFor(() => expect(w.show(region).icon).toBe('storm'))
})
it.each([
  () => response(start + minute),
  () => response(start - 61 * minute),
  () => response(start, 4),
  () => new Response(' '.repeat(65537) + '{}'),
])('fails closed on invalid forecast data', async (make) => {
  const send = vi.fn().mockResolvedValueOnce(make())
  vi.stubGlobal('fetch', send)
  const w = new Weather(
    () => {},
    () => start,
  )
  w.show(region)
  await vi.waitFor(() => expect(w.show(region)).toEqual({ text: '天気失敗' }))
  expect(send).toHaveBeenCalledTimes(1)
})
it('cancels an old region and never reuses it on revocation', async () => {
  let resolve!: (r: Response) => void
  const late = new Promise<Response>((r) => {
    resolve = r
  })
  const send = vi.fn().mockReturnValueOnce(late).mockResolvedValueOnce(response(start, 71))
  vi.stubGlobal('fetch', send)
  const w = new Weather(
    () => {},
    () => start,
  )
  w.show(region)
  const other = { ...region, latitude: 90 }
  w.show(other)
  expect(send.mock.calls[0]?.[1].signal.aborted).toBe(true)
  resolve(response())
  await vi.waitFor(() => expect(w.show(other).icon).toBe('snow'))
  w.configure(null)
  expect(w.show(other).text).toBe('天気…')
  w.stop()
})
it('fits weather, time, count and attribution in bordered header and tools', () => {
  const l = hubLayout('cards', true)
  expect(l.boxes.filter((b) => b.kind === 'text' && b.capture)).toHaveLength(1)
  for (const [role, text] of [
    ['footer', '88/88 午後88:88 *-888°F Open-Meteo'],
    ['footer', '88/88 午後88:88 !-888°F Open-Meteo'],
    ['footer', '88/88 午後88:88 天気失敗'],
    ['main', '● 天気・出典 Open-Meteo ↗'],
    ['trigger', '未完了 8888'],
  ] as const) {
    expect(fitLine(sanitizeGlyphs(text), roleInnerWidth(l, role) - 4)).toBe(text)
  }
  for (const icon of ['sun', 'moon', 'fog', 'partly', 'rain', 'cloud', 'storm', 'snow'] as const) {
    const b = weatherBitmap(icon)
    expect(b.px).toHaveLength(576)
    expect(b.px.some(Boolean)).toBe(true)
  }
})

it('refuses even a short pasted credential before city lookup', async () => {
  const s = parseSettings('')
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  s.sttProviders[0]!.endpoint.apiKey = 'abc'
  for (const value of ['abc', 'abc市', 'ａｂｃ'])
    await expect(findCities(value, s, new AbortController().signal)).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
})
it('expires the displayed estimate without shortening the request cooldown', async () => {
  let t = 0
  vi.spyOn(performance, 'now').mockImplementation(() => t)
  const send = vi.fn().mockResolvedValueOnce(response(start - 60 * minute))
  vi.stubGlobal('fetch', send)
  const w = new Weather(
    () => {},
    () => start + t,
  )
  w.show(region)
  await vi.waitFor(() => expect(w.show(region).text).toBe('*10°C'))
  t = minute
  expect(w.show(region).text).toBe('天気失敗')
  expect(send).toHaveBeenCalledOnce()
})

it('keeps valid city choices when a neighbouring result has an unusable label', async () => {
  const city = { name: '試験市', latitude: 10, longitude: 20 }
  const long = { ...city, country: 'あ'.repeat(61) }
  const result = (results: unknown[]) => Response.json({ generationtime_ms: 1, results })
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(result([long, city]))
      .mockResolvedValueOnce(result([long])),
  )
  const find = () => findCities('試験', parseSettings(''), new AbortController().signal)
  await expect(find()).resolves.toEqual([{ label: '試験市', latitude: 10, longitude: 20 }])
  await expect(find()).resolves.toEqual([])
})

it.each([undefined, '3600'])('keeps forecast rate limits across a change of locality (%s)', async (value) => {
  let t = 0
  vi.spyOn(performance, 'now').mockImplementation(() => t)
  const delay = value ? 60 * minute : 30 * minute
  const send = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: value ? { 'Retry-After': value } : {} }))
    .mockResolvedValueOnce(response(start + delay))
  vi.stubGlobal('fetch', send)
  const other = { ...region, latitude: 20 }
  const redraw = vi.fn()
  const w = new Weather(redraw, () => start + t)
  w.show(region)
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce())
  t = delay - 1
  w.show(other)
  expect(send).toHaveBeenCalledOnce()
  t = delay
  w.show(other)
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledTimes(2))
  expect(w.show(other).text).toBe('10°C')
})

it('distinguishes an old estimate from a failed refresh without increasing the request rate', async () => {
  let t = 0
  vi.spyOn(performance, 'now').mockImplementation(() => t)
  const send = vi
    .fn()
    .mockResolvedValueOnce(response(start - 14 * minute))
    .mockRejectedValueOnce(new Error())
  vi.stubGlobal('fetch', send)
  const redraw = vi.fn()
  const w = new Weather(redraw, () => start + t)
  w.show(region)
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledOnce())
  t = 16 * minute
  expect(w.show(region).text).toBe('10°C')
  t += minute
  expect(w.show(region).text).toBe('*10°C')
  expect(send).toHaveBeenCalledOnce()
  t = 30 * minute
  w.show(region)
  await vi.waitFor(() => expect(redraw).toHaveBeenCalledTimes(2))
  expect(w.show(region).text).toBe('!10°C')
})
