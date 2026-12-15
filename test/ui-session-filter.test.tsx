// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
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
    ['all', 'conversation'].map((id) => ({
      id,
      modeId: id,
      modeName: '会話',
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
  await vi.waitFor(() => expect(top().querySelectorAll('[data-session]')).toHaveLength(2))
  const filter = $('[data-testid=mode-filter]') as HTMLIonSegmentElement
  await vi.waitFor(() => expect(filter.scrollable).toBe(true))
  $('[data-filter=all]').click()
  await vi.waitFor(() => expect(top().querySelectorAll('[data-session]')).toHaveLength(1))
  expect($('[data-session=all]')).toBeTruthy()
  $('[data-testid=all-modes]').click()
  await vi.waitFor(() => expect(top().querySelectorAll('[data-session]')).toHaveLength(2))
})
