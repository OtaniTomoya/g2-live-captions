// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { $, click, harness, settle, top } from './helpers/ui'

const el = (name: string) => $('[data-testid=file-' + name + ']')
it.each(['save', 'cancel', 'switch', 'pagehide', 'error', 'empty'])(
  '§84 isolates an Excel preview and handles %s',
  async (why) => {
    const { env, db } = await harness()
    env.nav.selectTab('sessions')
    await settle()
    await click($('[data-testid=files-open]'))
    await vi.waitFor(() => expect(el('input')).toBeTruthy())
    const picker = el('input')
    expect(picker.getAttribute('accept')).toContain('.xlsx')
    const terminate = vi.fn()
    const postMessage = vi.fn()
    let worker!: Worker
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          worker = this as unknown as Worker
        }
        terminate = terminate
        postMessage = postMessage
      },
    )
    try {
      const file = new File(['file-content'], '資料.XLSX')
      Object.defineProperty(picker, 'files', { configurable: true, value: [file] })
      picker.dispatchEvent(new Event('change', { bubbles: true }))
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1))
      expect(postMessage.mock.calls[0]?.[0].name).toBeUndefined()
      expect(await db.files.count()).toBe(0)
      if (why === 'switch') env.nav.selectTab('settings')
      if (why === 'pagehide') window.dispatchEvent(new Event('pagehide'))
      if (why === 'switch' || why === 'pagehide') await vi.waitFor(() => expect(terminate).toHaveBeenCalledOnce())
      if (why === 'error') worker.onerror?.(new ErrorEvent('error', { message: 'private-error' }))
      else worker.onmessage?.(new MessageEvent('message', { data: why === 'empty' ? null : '合成した本文' }))
      await vi.waitFor(() => expect(terminate).toHaveBeenCalledOnce())
      if (why === 'save' || why === 'cancel') {
        await vi.waitFor(() => expect(el('text').textContent).toContain('合成した本文'))
        expect(top().textContent).toContain('数式')
        expect(await db.files.count()).toBe(0)
        await click(el(why))
        if (why === 'save') await vi.waitFor(() => expect(el('row').textContent).toContain('資料.XLSX'))
      } else if (why === 'error' || why === 'empty') {
        await vi.waitFor(() => expect(top().textContent).toContain('読み込めません'))
        expect(top().textContent).not.toContain('private-error')
      }
      expect(await db.files.count()).toBe(why === 'save' ? 1 : 0)
      if (why === 'save') expect((await db.fileBodies.toArray())[0]).toMatchObject({ kind: 'xlsx' })
      expect((await db.fileBodies.toArray()).map((r) => r.body)).toEqual(why === 'save' ? ['合成した本文'] : [])
    } finally {
      vi.unstubAllGlobals()
    }
  },
)
