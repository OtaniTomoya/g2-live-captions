import { z } from 'zod'
import { redact, type Settings } from './config'
import { abortable } from './llm/client'
import { FORECAST, GEOCODING } from './providers'
import { limitedBody } from './search'

export type Region = NonNullable<Settings['weather']>
type City = Pick<Region, 'label' | 'latitude' | 'longitude'>
const round = (n: number) => Math.round(n * 100) / 100
const name = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^\p{C}]+$/u)
const places = z.object({
  generationtime_ms: z.number(),
  results: z
    .array(
      z
        .object({
          name,
          country: name.optional(),
          admin1: name.optional(),
          latitude: z.number().min(-90).max(90),
          longitude: z.number().min(-180).max(180),
        })
        .nullable()
        .catch(null),
    )
    .max(8)
    .default([]),
})
const forecast = z.object({
  current_units: z.object({
    time: z.literal('unixtime'),
    temperature_2m: z.literal('°C'),
    weather_code: z.literal('wmo code'),
  }),
  current: z.object({
    time: z.number().int().nonnegative(),
    temperature_2m: z.number().min(-100).max(70),
    weather_code: z.number().int(),
    is_day: z.union([z.literal(0), z.literal(1)]),
  }),
})
class Limited extends Error {
  constructor(readonly delay: number) {
    super()
  }
}
async function get(path: string, params: Record<string, string>, caller: AbortSignal) {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(10000)])
  signal.throwIfAborted()
  const res = await abortable(
    fetch(path + '?' + new URLSearchParams(params), {
      signal,
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
    }),
    signal,
  )
  if (!res.ok) {
    void res.body?.cancel().catch(() => {})
    if (res.status === 429) {
      const value = res.headers.get('retry-after') ?? ''
      const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
      throw new Limited(Math.max(30 * 60000, delay || 0))
    }
    throw new Error()
  }
  return abortable(limitedBody(res, signal, 65536).json(), signal)
}
export function validPlace(term: string, s: Settings) {
  return (
    !s.privateMode &&
    term.length >= 2 &&
    term.length <= 60 &&
    /^[\p{L}\p{M} '’ー・-]+$/u.test(term) &&
    [term, term.normalize('NFKC')].every(
      (text) =>
        redact(text, s) === text &&
        ![...s.llmProviders, ...s.sttProviders].some(
          ({ endpoint }) => endpoint.apiKey && text.includes(endpoint.apiKey),
        ),
    )
  )
}
export async function findCities(term: string, s: Settings, signal: AbortSignal): Promise<City[]> {
  if (!validPlace(term, s)) throw new Error()
  const data = places.parse(await get(GEOCODING + '/v1/search', { name: term, language: 'ja', count: '8' }, signal))
  return data.results
    .filter((r) => r !== null)
    .map((r) => ({
      label: [...new Set([r.country, r.admin1, r.name].filter(Boolean))].join('・'),
      latitude: round(r.latitude),
      longitude: round(r.longitude),
    }))
    .filter((r) => r.label.length <= 180)
}
function condition(code: number, day: number) {
  if (code === 0) return day ? 'sun' : 'moon'
  if (code === 1 || code === 2) return 'partly'
  if (code === 3) return 'cloud'
  if ([45, 48].includes(code)) return 'fog'
  if ([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return 'rain'
  if ([71, 73, 75, 77, 85, 86].includes(code)) return 'snow'
  if ([95, 96, 99].includes(code)) return 'storm'
  throw new Error()
}
export type Condition = ReturnType<typeof condition>
type Reading = { time: number; c: number; icon: Condition }
const minute = 60000
function age(r: Reading, now: number) {
  const elapsed = now - r.time
  return elapsed < 0 ? Infinity : elapsed
}
/** Polled by the existing visible clock. Keep the provider cooldown even across location changes. */
export class Weather {
  private job: AbortController | undefined
  private point = ''
  private reading: Reading | undefined
  private next = 0
  private limited = 0
  private failed = false
  constructor(
    private redraw: () => void,
    private now: () => number,
  ) {}
  stop() {
    this.job?.abort()
    this.job = undefined
  }
  configure(region: Region | null) {
    const point = region ? round(region.latitude) + ',' + round(region.longitude) : ''
    if (point === this.point) return
    this.stop()
    this.point = point
    this.reading = undefined
    this.next = 0
    this.failed = false
  }
  show(region: Region): { text: string; icon?: Condition } {
    this.configure(region)
    if (this.reading && age(this.reading, this.now()) > 60 * minute) {
      this.reading = undefined
    }
    if (!this.job && performance.now() >= Math.max(this.next, this.limited)) {
      this.job = new AbortController()
      void this.load(region, this.job)
    }
    const r = this.reading
    if (!r) return { text: this.job ? '天気…' : '天気失敗' }
    const marker = this.failed ? '!' : age(r, this.now()) > 30 * minute ? '*' : ''
    return {
      text: marker + Math.round(region.fahrenheit ? r.c * 1.8 + 32 : r.c) + (region.fahrenheit ? '°F' : '°C'),
      icon: r.icon,
    }
  }
  private async load(region: Region, job: AbortController) {
    try {
      const { current: r } = forecast.parse(
        await get(
          FORECAST + '/v1/forecast',
          {
            latitude: String(round(region.latitude)),
            longitude: String(round(region.longitude)),
            current: 'temperature_2m,weather_code,is_day',
            timeformat: 'unixtime',
          },
          job.signal,
        ),
      )
      if (this.job !== job) return
      const reading: Reading = { time: r.time * 1000, c: r.temperature_2m, icon: condition(r.weather_code, r.is_day) }
      if (age(reading, this.now()) > 60 * minute) throw new Error()
      this.reading = reading
      this.failed = false
      this.next = performance.now() + 30 * minute
    } catch (e) {
      if (this.job !== job) return
      this.failed = true
      this.next = performance.now() + 5 * minute
      if (e instanceof Limited) this.limited = performance.now() + e.delay
    }
    if (this.job === job) {
      this.job = undefined
      this.redraw()
    }
  }
}
