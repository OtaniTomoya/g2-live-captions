import { expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, SettingsSchema } from '../src/config'
import { dashboardBrief } from '../src/dashboard'
import { fits } from '../src/glasses/text'
import type { TaskRow } from '../src/tasks'

const now = new Date(2026, 11, 29, 22, 38).getTime()
const settings = SettingsSchema.parse(DEFAULT_SETTINGS)
function task(title: string, patch: Partial<TaskRow> = {}): TaskRow {
  return {
    id: crypto.randomUUID(),
    title,
    due: null,
    status: 'open',
    category: '仕事',
    urgent: false,
    revision: 1,
    createdAt: now,
    ...patch,
  }
}
const recap = (text: string) => ({
  points: [{ kind: 'overview' as const, text, sources: [{ id: 1, start: 0, quote: '本文を持ち出さない' }] }],
})
it('limits open items and omits sources, other states, links and hidden fields', () => {
  const rows = [
    task('後で'),
    task('対象外', { status: 'dismissed' }),
    task('済', { status: 'done' }),
    task('手続き', { due: '2026-12-30' }),
    task('資料', { urgent: true }),
  ]
  const text = dashboardBrief(settings, now, rows, recap('確認 https://example.invalid/t'))
  expect(text).toContain('2026/12/29 22:38 時点')
  expect(text).toContain('やること 3件\n! 資料\n12-30 手続き')
  expect(text).toContain('確認')
  expect(text).not.toMatch(/本文|対象外|後で|済|example|https|仕事/)
  expect(rows[0]?.title).toBe('後で')
})
it.each([
  '一'.repeat(500),
  '人👩🏻‍💻'.repeat(300),
  'a'.repeat(500),
  'क'.repeat(400),
  '\n'.repeat(1000),
  'https://example.invalid/path',
  'ü'.repeat(200),
])('fits both widget views %#', (input) => {
  const text = dashboardBrief(settings, now, [task(input), task(input)], recap(input))
  const lines = text.split('\n')
  expect(lines.length).toBeLessThanOrEqual(8)
  expect(lines.every((s) => fits(s, 300))).toBe(true)
  expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(512)
})
it('handles no snapshot, disabled fields and privacy', () => {
  expect(() => dashboardBrief(settings, now, null, undefined)).toThrow()
  expect(() => dashboardBrief({ ...settings, privateMode: true }, now, [], null)).toThrow()
  expect(dashboardBrief(settings, now, [], undefined)).not.toContain('要約')
  expect(dashboardBrief(settings, now, null, null)).not.toContain('やること')
})
it('rejects credentials even beyond the visible prefix', () => {
  const key = 'g2cal_' + 'A'.repeat(43)
  const text = dashboardBrief(settings, now, [task('会議'.repeat(35) + key)], recap(key))
  expect(text).not.toMatch(/会議|g2cal/)
  expect(text.match(/非表示/g)).toHaveLength(2)
})
it('refuses malformed dates before they enter a display line', () => {
  expect(() => dashboardBrief(settings, now, [task('予定', { due: '2026-12-30\n偽の行' })], null)).toThrow()
})
it('uses the current time zone on each refresh', () => {
  const Original = Intl.DateTimeFormat
  const instant = Date.UTC(2026, 11, 29, 16, 0)
  function render(timeZone: string) {
    vi.stubGlobal('Intl', {
      DateTimeFormat: class extends Original {
        constructor(locale: string, opts: Intl.DateTimeFormatOptions) {
          super(locale, { ...opts, timeZone })
        }
      },
    })
    try {
      return dashboardBrief(settings, instant, [], undefined)
    } finally {
      vi.unstubAllGlobals()
    }
  }
  expect(render('Asia/Tokyo')).toContain('2026/12/30 01:00')
  expect(render('America/New_York')).toContain('2026/12/29 11:00')
})
it('distinguishes dates in different years', () => {
  const text = dashboardBrief(
    settings,
    now,
    [task('手続き', { due: '2026-01-10' }), task('手続き', { due: '2027-01-10' })],
    undefined,
  )
  expect(text).toContain('01-10 手続き')
  expect(text).toContain('2027-01-10 手続き')
})
