import { expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/config'
import type { Frame } from '../src/glasses/frame'
import { agentLayout, ICON_SIZE, PAGE_LINES, roleInnerWidth, SCREEN } from '../src/glasses/layout'
import { fits } from '../src/glasses/text'
import { AgentReader, agentPages } from '../src/lifecycle/agent-reader'

it('§126 fits every page and restarts inactivity only on a page change', () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    agents: [
      {
        id: 'a',
        kind: 'model' as const,
        model: 'example',
        label: '東京営業部'.repeat(6),
        endpoint: {
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'synthetic-value',
          keyOrigin: 'https://api.openai.com',
        },
      },
    ],
  }
  expect(agentPages(settings, 'a', 'synthetic-\nvalue')).toEqual([])
  expect(agentPages(settings, 'a', '説明 example.שלום/docs')[0]?.main).toBe('説明')
  expect(agentPages(settings, 'a', '項目 [12]')[0]?.main).toBe('項目 [12]')
  expect(agentPages(settings, 'a', '[12:30] 出発')[0]?.main).toBe('[12:30] 出発')
  for (const host of ['192.0.2.1:8080', '[2001:db8::1]'])
    expect(agentPages(settings, 'a', '確認先 ' + host + '/report')[0]?.main).toBe('確認先')
  const pages = agentPages(settings, 'a', '今回の計画を説明します。'.repeat(500))
  expect(pages.length).toBeGreaterThan(10)
  const show = vi.fn<(f: Frame) => void>()
  const exit = vi.fn()
  const reader = new AgentReader(pages, show, exit)
  vi.useFakeTimers()
  try {
    reader.draw()
    const frame = show.mock.calls[0]![0]
    expect(frame.images.icon?.px.length).toBe(ICON_SIZE * ICON_SIZE)
    expect(frame.images.icon?.px.some((x) => x > 0)).toBe(true)
    for (const b of frame.layout.boxes) {
      expect(b.x + b.w).toBeLessThanOrEqual(SCREEN.width)
      expect(b.y + b.h).toBeLessThanOrEqual(SCREEN.height)
    }
    for (const { main, footer } of pages) {
      expect(main.split('\n').length).toBeLessThanOrEqual(PAGE_LINES)
      expect(footer).toMatch(/ ［接続1 東京.*］$/)
      expect(fits(footer, roleInnerWidth(frame.layout, 'footer'))).toBe(true)
    }
    vi.advanceTimersByTime(59000)
    reader.input({ kind: 'scrollDown' })
    expect(show.mock.calls.at(-1)?.[0].text).toEqual(pages[1])
    vi.advanceTimersByTime(30000)
    reader.draw()
    vi.advanceTimersByTime(29999)
    expect(exit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(exit).toHaveBeenCalledOnce()
  } finally {
    reader.dispose()
    vi.useRealTimers()
  }
})

it('§127 preserves the close hint, connection number and name on every lens page', () => {
  const agents = Array.from({ length: 20 }, (_, i) => ({
    id: crypto.randomUUID(),
    kind: 'model' as const,
    model: 'example',
    label: '東京営業部'.repeat(8),
    endpoint: { baseUrl: 'https://api.openai.com/v1', apiKey: 'synthetic-' + i, keyOrigin: 'https://api.openai.com' },
  }))
  const settings = { ...DEFAULT_SETTINGS, privateMode: true, agents }
  const target = agents[19]!
  const answer = '確認しました。\n'.repeat(1500)
  expect(agentPages(settings, target.id, answer)).toEqual([])
  const pages = agentPages(settings, target.id, answer, 'lens')
  expect(pages.length).toBeGreaterThan(100)
  const page = agentLayout('start')
  expect(page.screen).toBe('start')
  expect(page.boxes.filter((b) => b.kind === 'text' && b.capture)).toHaveLength(1)
  expect(page.boxes.some((b) => b.kind === 'image' && b.role === 'icon')).toBe(true)
  for (const [i, { footer, main }] of pages.entries()) {
    expect(footer).toContain(i + 1 + '/' + pages.length + ' ［接続20 東京')
    expect(footer.endsWith('］　2回タップ 閉じる')).toBe(true)
    expect(fits(footer, roleInnerWidth(page, 'footer'))).toBe(true)
    expect(main.length).toBeLessThanOrEqual(900)
  }
  target.label = '1. 営業用'
  expect(agentPages(settings, target.id, '回答', 'lens')[0]?.footer).toContain('［接続20 1. 営業用］')
})
