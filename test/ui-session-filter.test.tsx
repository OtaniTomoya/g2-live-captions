// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { readFileSync } from 'node:fs'
import { initialize } from '@ionic/core/components'
import { defineCustomElement as checkbox } from '@ionic/core/components/ion-checkbox.js'
import { defineCustomElement as segment } from '@ionic/core/components/ion-segment.js'
import { defineCustomElement as button } from '@ionic/core/components/ion-segment-button.js'
import { addIcons } from 'ionicons'
import {
  chatbubblesOutline,
  checkmarkCircle,
  homeOutline,
  micOutline,
  settingsOutline,
  shareOutline,
  sparklesOutline,
  textOutline,
} from 'ionicons/icons'
import { expect, it, vi } from 'vitest'
import { session } from './helpers/lifecycle'
import { $, click, harness, top } from './helpers/ui'

// ion-select registers ion-icon for the whole document, including the app tabs.
document.dir = 'ltr'
addIcons({
  chatbubblesOutline,
  checkmarkCircle,
  homeOutline,
  micOutline,
  settingsOutline,
  shareOutline,
  sparklesOutline,
  textOutline,
})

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

it('selects and deselects rows through real Ionic checkboxes without opening the session', async () => {
  checkbox()
  const h = await harness()
  await h.db.sessions.add({
    ...session('row'),
    endedAt: 100,
    title: '練習用の長い会話名'.repeat(8),
    saveIncomplete: true,
  })
  await h.env.store.changeFolder({ type: 'save', before: null, name: '受信箱' })
  h.env.nav.selectTab('sessions')
  await vi.waitFor(() => expect($('[data-testid=folder-select]')).toBeTruthy())
  await click($('[data-testid=folder-select]'))
  const box = $('[data-pick=row]') as HTMLIonCheckboxElement
  await vi.waitFor(() => expect(box.checked).toBe(false))
  const label = $('[data-session=row] ion-checkbox ion-label')
  expect(label.textContent).toContain('一部を保存できませんでした')
  expect(label.style.whiteSpace).toBe('normal')
  expect(label.style.overflowWrap).toBe('anywhere')
  await click(label)
  await vi.waitFor(() => expect($('[data-testid=folder-move]').textContent).toContain('1件'))
  expect(box.checked).toBe(true)
  await click(box)
  await vi.waitFor(() => expect($('[data-testid=folder-move]').textContent).toContain('0件'))
  expect(box.checked).toBe(false)
})

it('refreshes the selected Ionic folder count after deleting a conversation', async () => {
  const { defineCustomElement } = await import('@ionic/core/components/ion-select.js')
  defineCustomElement()
  const h = await harness()
  await h.db.sessions.bulkAdd(['first', 'last'].map((id) => ({ ...session(id), endedAt: 100 })))
  await h.store.refreshSessions()
  h.env.nav.selectTab('sessions')
  const text = () => $('[data-testid=folder-filter]').shadowRoot?.querySelector('.select-text')?.textContent
  await vi.waitFor(() => expect(text()).toContain('2件'))
  await vi.waitFor(() =>
    expect(document.querySelector('ion-icon[name="home-outline"]')?.shadowRoot?.querySelector('svg')).toBeTruthy(),
  )
  await h.store.deleteSession('first')
  await vi.waitFor(() => expect(text()).toContain('1件'))
})

it('opts in through a real Ionic toggle and resets after the clipboard settles', async () => {
  const { defineCustomElement } = await import('@ionic/core/components/ion-toggle.js')
  defineCustomElement()
  const h = await harness()
  await h.db.sessions.add({ ...session('export'), endedAt: 100 })
  await h.db.cues.add({
    sessionId: 'export',
    at: 50,
    kind: 'summary',
    label: '要約',
    text: '要約例',
    trigger: '',
    quiet: false,
  })
  await h.store.refreshSessions()
  h.env.nav.selectTab('sessions')
  await vi.waitFor(() => expect($('[data-session=export]')).toBeTruthy())
  await click($('[data-session=export]'))
  const toggle = () => $('[data-testid=export-cues]') as HTMLIonToggleElement
  await vi.waitFor(() => expect(toggle().checked).toBe(false))
  await vi.waitFor(() => expect(toggle().getAttribute('role')).toBe('switch'))
  await click(toggle())
  await vi.waitFor(() => expect(toggle().checked).toBe(true))
  const writeText = vi.fn()
  vi.stubGlobal(
    'navigator',
    Object.create(navigator, { share: { value: undefined }, clipboard: { value: { writeText } } }),
  )
  try {
    await click($('[data-testid=export]'))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('要約例'))
    await vi.waitFor(() => expect(toggle().checked).toBe(false))
  } finally {
    vi.unstubAllGlobals()
  }
})

it('edits a saved utterance through Ionic inputs and assigns its speaker from the checkbox label', async () => {
  initialize({ mode: 'ios', animated: false })
  checkbox()
  const input = await import('@ionic/core/components/ion-input.js')
  const textarea = await import('@ionic/core/components/ion-textarea.js')
  input.defineCustomElement()
  textarea.defineCustomElement()
  const h = await harness()
  await h.db.sessions.add({ ...session('speech'), endedAt: 100 })
  const key = await h.db.segments.add({ sessionId: 'speech', speaker: 'unknown', at: 10, text: '最初' })
  await h.store.refreshSessions()
  h.env.nav.selectTab('sessions')
  await vi.waitFor(() => expect($('[data-session=speech]')).toBeTruthy())
  await click($('[data-session=speech]'))
  await vi.waitFor(() => expect($('[data-testid=edit-transcript]')).toBeTruthy())
  await click($('[data-testid=edit-transcript]'))
  await vi.waitFor(() => expect($('[data-testid=add-person]')).toBeTruthy())
  await click($('[data-testid=add-person]'))
  const name = await ($('[data-person]') as HTMLIonInputElement).getInputElement()
  const text = await ($('[data-text]') as HTMLIonTextareaElement).getInputElement()
  expect(text.value).toBe('最初')
  name.value = '司会'
  name.dispatchEvent(new Event('input', { bubbles: true }))
  text.value = '訂正'
  text.dispatchEvent(new Event('input', { bubbles: true }))
  await click($('[data-speech] span'))
  await vi.waitFor(() => expect($('[data-assign]').textContent).toContain('司会'))
  await click($('[data-assign]'))
  await click($('[data-testid=save-transcript]'))
  await vi.waitFor(async () => expect((await h.db.segments.get(key))?.editedText).toBe('訂正'))
  await vi.waitFor(() => expect($('.turn-head').textContent).toContain('司会'))
  const style = document.createElement('style')
  style.textContent = readFileSync('src/ui/theme.css', 'utf8')
  document.head.append(style)
  try {
    expect(getComputedStyle($('.turn')).overflowWrap).toBe('anywhere')
  } finally {
    style.remove()
  }
  const person = (await h.db.sessions.get('speech'))?.participants?.[0]
  expect(person?.name).toBe('司会')
  expect((await h.db.segments.get(key))?.participantId).toBe(person?.id)
})
