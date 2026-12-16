import { expect, it } from 'vitest'
import { dayClock, remainingDay } from '../src/daily'

const time = (h: number, m = 0) => +new Date(2026, 11, 31, h, m)
const timed = (start: number, end: number, allDay = false) => ({
  start,
  end,
  allDay,
  summary: '',
  description: '',
  location: '',
  attendeeCount: 0,
})
it('clips at now and midnight, excluding adjacent days and all-day events from timed counts', () => {
  const day = remainingDay(
    [
      timed(time(0), time(24), true),
      timed(time(8), time(9)),
      timed(time(24), time(26)),
      timed(time(8), time(10)),
      timed(time(10), time(11)),
      timed(time(23), time(25)),
    ],
    time(9),
  )
  expect(day).toMatchObject({ timed: 3, allDay: 1, clashes: [], gaps: [{ start: time(11), end: time(23) }] })
  expect(day.remaining).toHaveLength(4)
})
it('coalesces nested and simultaneous overlap boundaries regardless of input order', () => {
  const day = remainingDay(
    [timed(time(10), time(11)), timed(time(8), time(13)), timed(time(10, 15), time(10, 25)), timed(time(11), time(12))],
    time(9),
  )
  expect(day.clashes).toEqual([{ start: time(10), end: time(12) }])
  expect(day.gaps).toEqual([{ start: time(13), end: time(24) }])
})
it('keeps the local midnight and distinguishes repeated times on clock changes', () => {
  const before = process.env.TZ
  try {
    process.env.TZ = 'America/New_York'
    for (const [month, date, hours] of [
      [2, 8, 23],
      [10, 1, 25],
    ] as const) {
      const start = +new Date(2026, month, date)
      expect(remainingDay([], start).gaps).toEqual([{ start, end: start + hours * 3600000 }])
      const clock = dayClock(start)
      expect(clock(start + 5400000)).toContain('GMT')
      expect(clock(start + 5400000)).not.toBe(clock(start + 9000000))
    }
  } finally {
    if (before === undefined) delete process.env.TZ
    else process.env.TZ = before
  }
})
