// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { $, click, disabled, harness, input, settle, top } from './helpers/ui'

const control = (id: string) => $(`[data-testid="script-${id}"]`)
async function page() {
  const h = await harness()
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid="nav-presentation"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('台本を保存'))
  return h
}
it('keeps the original script until replacement or deletion is confirmed', async () => {
  const h = await page()
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error())
  try {
    const first = '# 開会\n第一部\n# 結び\nまとめ'
    await input(control('body'), first)
    await click(control('save'))
    await vi.waitFor(() => expect(top().textContent).toContain('最新の台本を読み込む'))
    await input(control('body'), '𠮷'.repeat(60001))
    expect(disabled(control('save'))).toBe(true)
    await input(control('body'), '第二稿')
    h.overlays.confirmAnswers.push(false)
    await click(control('save'))
    expect(h.overlays.confirms.length).toBeGreaterThan(0)
    await click(control('load'))
    await vi.waitFor(() => expect((control('body') as HTMLTextAreaElement).value).toBe(first))
    h.overlays.confirmAnswers.push(false)
    await click(control('delete'))
    expect(top().textContent).toContain('最新の台本を読み込む')
    await click(control('delete'))
    await vi.waitFor(() => expect(top().textContent).not.toContain('最新の台本を読み込む'))
    expect(send).not.toHaveBeenCalled()
  } finally {
    send.mockRestore()
  }
})
function select(file: File) {
  const picker = control('input')
  Object.defineProperty(picker, 'files', { value: [file], configurable: true })
  picker.dispatchEvent(new Event('change', { bubbles: true }))
}
it('shows one section at a time as plain text and retains edits on failed import', async () => {
  const h = await page()
  const body = '# 序\n<img src="https://example.invalid/photo">\n\n# 完\n最後'
  select(new File([body], 'sample.md'))
  await vi.waitFor(() => expect(control('body').getAttribute('value')).toBe(body))
  expect(await h.db.script.count()).toBe(0)
  await click(control('sections'))
  expect(control('section').textContent).toContain('<img')
  expect(control('section').querySelector('img')).toBeNull()
  expect(control('section').textContent).not.toContain('最後')
  await click(control('next'))
  expect(control('section').textContent).toContain('最後')
  select(new File(['あ'.repeat(60001)], 'sample.txt'))
  await vi.waitFor(() => expect(top().textContent).toContain('6万文字以内'))
  expect(control('body').getAttribute('value')).toBe(body)
  h.overlays.confirmAnswers.push(false)
  select(new File(['新しい原稿'], 'sample.txt'))
  await vi.waitFor(() => expect(h.overlays.confirms).toContain('編集中の台本を置き換えますか'))
  expect(control('body').getAttribute('value')).toBe(body)
})
it('does not overwrite another draft or import after tab departure', async () => {
  const h = await page()
  await input(control('body'), '作業中')
  const file = new File(['新稿'], 'sample.md')
  let release!: () => void
  const bytes = file.arrayBuffer()
  const read = vi.spyOn(file, 'arrayBuffer').mockImplementation(
    () =>
      new Promise((resolve) => {
        release = () => resolve(bytes)
      }),
  )
  select(file)
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
  h.env.nav.selectTab('home')
  await settle()
  release()
  await settle()
  h.env.nav.selectTab('settings')
  await vi.waitFor(() => expect((control('body') as HTMLTextAreaElement).value).toBe('作業中'))
  await h.db.script.put({ id: 'latest', revision: crypto.randomUUID(), body: '別の画面' })
  await vi.waitFor(() => expect(top().textContent).toContain('保存済みの台本が変わりました'))
  expect(disabled(control('save'))).toBe(true)
  expect((control('body') as HTMLTextAreaElement).value).toBe('作業中')
})
it.each(['hidden', 'return'])('retains a file selected during picker visibility changes (%s)', async (moment) => {
  await page()
  await vi.waitFor(() => expect(disabled(control('pick'))).toBe(false))
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    await settle()
    const file = new File(['発表原稿'], 'draft.txt')
    if (moment === 'hidden') select(file)
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    if (moment === 'return') select(file)
    await vi.waitFor(() => expect(control('body').getAttribute('value')).toBe('発表原稿'))
  } finally {
    hidden.mockRestore()
  }
})

it('§105 opens only a saved version, refuses unsaved edits and persists the pause preference', async () => {
  const h = await page()
  const openScript = vi.fn(() => true)
  Object.assign(h.controller, { openScript })
  await input(control('body'), '新しい台本')
  expect(disabled(control('start'))).toBe(true)
  await click(control('save'))
  await vi.waitFor(() => expect(disabled(control('start'))).toBe(false))
  await click(control('start'))
  expect(openScript).toHaveBeenCalledWith((await h.db.script.get('latest'))?.revision)
  const toggle = $('[data-testid="scriptHidePaused"]')
  toggle.dispatchEvent(new CustomEvent('ionChange', { detail: { checked: true }, bubbles: true }))
  await vi.waitFor(() => expect(h.store.get().settings.scriptHidePaused).toBe(true))
  await input(control('body'), '次の原稿')
  expect(disabled(control('start'))).toBe(true)
  await click(control('start'))
  expect(openScript).toHaveBeenCalledOnce()
})

it('§106 Home opens the editor without revealing the saved text, starting capture or displaying it on glasses', async () => {
  const h = await harness()
  await h.db.script.put({ id: 'latest', revision: 'r', body: '保存中の原稿' })
  const openScript = vi.fn(() => true)
  Object.assign(h.controller, { openScript })
  const start = vi.spyOn(h.controller, 'startSession')
  await settle()
  expect(top().textContent).not.toContain('保存中の原稿')
  await click($('[data-testid=presentation-shortcut]'))
  await vi.waitFor(() => expect(top().textContent).toContain('最新の台本を読み込む'))
  expect(top().textContent).not.toContain('保存中の原稿')
  await click(control('load'))
  await vi.waitFor(() => expect(control('body').getAttribute('value')).toBe('保存中の原稿'))
  expect(openScript).not.toHaveBeenCalled()
  expect(start).not.toHaveBeenCalled()
})

it('§106 only offers tap-to-start advice on the mode picker', async () => {
  const h = await harness()
  const hint = 'グラスをタップしても、このモードで始まります'
  expect(top().textContent).toContain(hint)
  for (const style of ['cards', 'text', 'plain'] as const) {
    await h.store.update((s) => ({ ...s, hub: { ...s.hub, style, tools: ['present'] } }))
    await settle()
    expect(top().textContent).not.toContain(hint)
  }
})

it('§107 requires a saved script and consent before starting recognition', async () => {
  const h = await page()
  const startPresentation = vi.fn(async () => {})
  Object.assign(h.controller, { startPresentation })
  await input(control('body'), '冒頭のあいさつです。')
  expect(disabled(control('follow'))).toBe(true)
  await click(control('save'))
  await vi.waitFor(() => expect(disabled(control('follow'))).toBe(false))
  h.overlays.confirmAnswers.push(false, true)
  await click(control('follow'))
  expect(h.overlays.confirmMessages.at(-1)).toContain('同意')
  expect(h.overlays.confirmMessages.at(-1)).toContain('会話履歴')
  expect(startPresentation).not.toHaveBeenCalled()
  await click(control('follow'))
  expect(startPresentation).toHaveBeenCalledWith(
    (await h.db.script.get('latest'))?.revision,
    expect.anything(),
    expect.any(Function),
  )
})
it('does not overwrite another draft or import after same-tab page departure', async () => {
  const h = await page()
  await input(control('body'), '作業中')
  const file = new File(['新稿'], 'sample.md')
  let release!: () => void
  const bytes = file.arrayBuffer()
  const read = vi.spyOn(file, 'arrayBuffer').mockImplementation(
    () =>
      new Promise((resolve) => {
        release = () => resolve(bytes)
      }),
  )
  select(file)
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
  await click($('[data-testid="audience-open"]'))
  await vi.waitFor(() => expect(top().textContent).toContain('参加コードを知る人'))
  release()
  await settle()
  await settle()
  expect(h.overlays.confirms).not.toContain('編集中の台本を置き換えますか')
  h.env.nav.pop()
  await settle()
  expect((control('body') as HTMLTextAreaElement).value).toBe('作業中')
})
