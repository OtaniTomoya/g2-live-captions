// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { render } from 'preact'
import { expect, it, vi } from 'vitest'
import { EnvProvider } from '../src/ui/env'
import { PresentationQuestion } from '../src/ui/presentation-question'
import { $, byText, click, disabled, FAKE_LLM_KEY, harness, input, ion } from './helpers/ui'

it('lets presenter select five documents, review explicit evidence and return', async () => {
  const h = await harness()
  await h.controller.startSession({ modeId: 'conversation', mic: 'phone' })
  const action = vi.fn()
  h.env.controller.presentationControl = action
  const root = document.createElement('section')
  document.body.append(root)
  const show = (extra = {}) => {
    const hold = { id: 'q1', question: '開演はいつですか', ids: [], message: '', busy: false, ticket: '', ...extra }
    const live = {
      ...h.controller.getState().live!,
      id: 'presentation',
      micError: { message: 'マイクを開始できません', fix: '許可を確認してください' },
      presentation: { line: 2, hold, total: 4, focus: false, invalid: false },
    }
    render(
      <EnvProvider env={h.env}>
        <PresentationQuestion live={live} />
      </EnvProvider>,
      root,
    )
  }
  try {
    await h.db.fileFolders.add({ id: 'private', key: '内部', name: '内部' })
    await h.db.files.bulkAdd(
      Array.from({ length: 40 }, (_, i) => ({ id: 'other' + i, title: '別資料', createdAt: 100 + i, bytes: 50 })),
    )
    const names = ['資料1', '資料2', '資料3', '資料4', '資料5', '資料6', FAKE_LLM_KEY]
    await h.db.files.bulkAdd(
      names.map((title, i) => ({
        id: String(i),
        createdAt: i,
        title,
        bytes: 3,
        ...(i === 0 ? { folderId: 'private' } : {}),
      })),
    )
    show()
    const button = (s: string) => byText(s, 'ion-button', root)
    const box = (s: string) => byText(s, 'span', root).closest<HTMLElement>('ion-checkbox')!
    await vi.waitFor(() => expect(root.querySelectorAll('ion-checkbox')).toHaveLength(30))
    await input($('ion-input', root), '資料1')
    expect(box('資料1').closest('ion-item')?.textContent).toContain('内部')
    await input($('ion-input', root), '資料')
    await click(button('さらに表示'))
    expect(root.textContent).toContain('マイクを開始できません')
    expect(root.textContent).not.toContain('録音は続いています')
    expect(disabled(button('資料から探す'))).toBe(true)
    for (const n of names.slice(0, 5)) await ion(box(n), 'ionChange', { checked: true })
    expect(disabled(box('資料6'))).toBe(true)
    await input($('ion-textarea', root), FAKE_LLM_KEY)
    expect(disabled(button('資料から探す'))).toBe(true)
    await input($('ion-textarea', root), '明日の開演は何時ですか')
    expect(action).not.toHaveBeenCalled()
    await click(button('資料から探す'))
    expect(action).toHaveBeenCalledWith('presentation', {
      question: '明日の開演は何時ですか',
      ids: ['0', '1', '2', '3', '4'],
    })
    show({
      ticket: 't1',
      ids: ['0'],
      question: '明日の開演は何時ですか',
      hits: [{ index: 0, title: '資料1', position: 1, text: '<img src="https://example.invalid/image">開演は十一時' }],
      origin: 'https://example.invalid',
    })
    expect(root.textContent).toContain('開演は十一時')
    expect(root.textContent).toContain('内部')
    expect(root.querySelector('img')).toBeNull()
    expect(root.textContent).toContain('最大2回')
    expect(root.textContent).toContain('https://example.invalid に送ります')
    await click(button('送信してグラスに回答を表示'))
    expect(action).toHaveBeenLastCalledWith('presentation', { confirm: 't1' })
    await click(button('台本に戻る'))
    expect(action).toHaveBeenLastCalledWith('presentation', 'return')
  } finally {
    render(null, root)
    root.remove()
  }
})
it.each(['pagehide', 'nav', 'tab', 'unmount'])('returns from the current question only once on %s', async (reason) => {
  const h = await harness()
  await h.controller.startSession({ modeId: 'conversation', mic: 'phone' })
  const action = vi.fn()
  h.env.controller.presentationControl = action
  const root = document.createElement('ion-nav')
  document.body.append(root)
  const hold = { id: 'q1', question: '開演はいつですか', ids: [], message: '', busy: true, ticket: '' }
  const live = {
    ...h.controller.getState().live!,
    id: 'presentation',
    presentation: { line: 2, hold, total: 4, focus: false, invalid: false },
  }
  try {
    render(
      <EnvProvider env={h.env}>
        <PresentationQuestion live={live} />
      </EnvProvider>,
      root,
    )
    expect(action).not.toHaveBeenCalled()
    if (reason === 'nav') root.dispatchEvent(new Event('ionNavWillChange'))
    if (reason === 'tab') h.env.nav.selectTab('settings')
    if (reason === 'pagehide') window.dispatchEvent(new Event('pagehide'))
    if (reason === 'unmount') render(null, root)
    expect(action).toHaveBeenCalledWith('presentation', { leave: 'q1' })
    render(null, root)
    window.dispatchEvent(new Event('pagehide'))
    expect(action).toHaveBeenCalledTimes(1)
  } finally {
    render(null, root)
    root.remove()
  }
})
