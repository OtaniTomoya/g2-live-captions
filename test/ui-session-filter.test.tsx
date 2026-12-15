// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { initialize } from '@ionic/core/components'
import { defineCustomElement as segment } from '@ionic/core/components/ion-segment.js'
import { defineCustomElement as button } from '@ionic/core/components/ion-segment-button.js'
import { expect, it, vi } from 'vitest'
import { $, harness, top } from './helpers/ui'

it('Ionic mode filter distinguishes a mode named all from clearing the filter', async () => {
  initialize({ mode: 'ios', animated: false })
  segment()
  button()
  const h = await harness()
  await h.db.sessions.bulkAdd(
    ['all', 'conversation', 'a', 'b', 'c', 'd'].map((id) => ({
      id,
      modeId: id,
      modeName: '長いモード名を使って表示を確認',
      startedAt: 1000,
      endedAt: 2000,
      lastActiveAt: 2000,
      state: {
        cueState: 'on' as const,
        cuePausedUntil: null,
        summary: '',
        summarizedThrough: 0,
        recordingDesired: false,
        lastRecapAt: null,
        prepNote: '',
      },
      gaps: [],
      llmCalls: 0,
      costUsd: 0,
    })),
  )
  h.env.nav.selectTab('sessions')
  await h.store.refreshSessions()
  await vi.waitFor(() => expect(top().querySelectorAll('[data-session]')).toHaveLength(6))
  const filter = $('[data-testid=mode-filter]') as HTMLIonSegmentElement
  await vi.waitFor(() => expect(filter.scrollable).toBe(true))
  const style = document.createElement('style')
  style.textContent = readFileSync('src/ui/theme.css', 'utf8')
  document.head.append(style)
  try {
    expect(getComputedStyle(filter).gridAutoColumns).toContain('max-content')
    expect(getComputedStyle(filter).marginInline).toBe('16px')
    expect(Number.parseFloat(getComputedStyle($('[data-filter=all]')).maxWidth)).toBeCloseTo(window.innerWidth * 0.7)
  } finally {
    style.remove()
  }
  $('[data-filter=all]').click()
  await vi.waitFor(() => expect(top().querySelectorAll('[data-session]')).toHaveLength(1))
  expect($('[data-session=all]')).toBeTruthy()
  expect(filter.value).toBe('mode:all')
  $('[data-testid=all-modes]').click()
  await vi.waitFor(() => expect(top().querySelectorAll('[data-session]')).toHaveLength(6))
  $('[data-filter=all]').click()
  await vi.waitFor(() => expect(top().querySelectorAll('[data-session]')).toHaveLength(1))
  await h.store.deleteSession('all')
  await vi.waitFor(() => expect(filter.value).toBe('all'))
  expect(top().querySelectorAll('[data-session]')).toHaveLength(5)
})
