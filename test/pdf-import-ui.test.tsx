// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { $, click, harness, input, settle, top } from './helpers/ui'

vi.mock('../src/pdf-import', () => ({ pdfText: vi.fn() }))

import { pdfText } from '../src/pdf-import'

const el = (name: string) => $('[data-testid=file-' + name + ']')
it.each(['save', 'switch', 'pagehide', 'cancel', 'empty', 'error'])(
  '§83 reviews PDF text locally before %s',
  async (why) => {
    const { env, db } = await harness()
    env.nav.selectTab('sessions')
    await settle()
    await click($('[data-testid=files-open]'))
    await vi.waitFor(() => expect(el('input')).toBeTruthy())
    const picker = el('input')
    expect(picker.getAttribute('accept')).toContain('.pdf')
    const mock = vi.mocked(pdfText).mockReset()
    let finish!: (body: string) => void
    const pending = new Promise<string>((resolve) => {
      finish = resolve
    })
    if (why === 'error') mock.mockRejectedValueOnce(new Error('private-error'))
    else mock.mockReturnValueOnce(pending)
    const file = new File(['file-content'], '資料.PDF')
    Object.defineProperty(picker, 'files', { configurable: true, value: [file] })
    picker.dispatchEvent(new Event('change', { bubbles: true }))
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1))
    expect(await db.files.count()).toBe(0)
    if (why === 'switch') env.nav.selectTab('settings')
    if (why === 'pagehide') window.dispatchEvent(new Event('pagehide'))
    if (why === 'switch' || why === 'pagehide')
      await vi.waitFor(() => expect(mock.mock.calls[0]?.[1].aborted).toBe(true))
    finish(why === 'empty' ? '' : '1ページ\n本文と不要な文字')
    await settle()
    if (why === 'save' || why === 'cancel') {
      await vi.waitFor(() => expect(top().textContent).toContain('非表示'))
      expect(await db.files.count()).toBe(0)
      await input(el('body'), '1ページ\n本文')
      await click(el(why))
      if (why === 'save') await vi.waitFor(() => expect(el('row').textContent).toContain('資料.PDF'))
    } else if (why === 'error' || why === 'empty') {
      expect(top().textContent).not.toContain('private-error')
      expect(top().querySelector('[data-testid=file-save]')).toBeNull()
    }
    expect((await db.fileBodies.toArray()).map((r) => r.body)).toEqual(why === 'save' ? ['1ページ\n本文'] : [])
  },
)
