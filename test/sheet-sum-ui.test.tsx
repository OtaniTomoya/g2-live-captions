// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { deleteAllData } from '../src/db'
import { $, click, harness, input, ion, settle, top } from './helpers/ui'

const el = (name: string) => $('[data-testid=sum-' + name + ']')
it.each(['edit', 'delete', 'pagehide', 'switch', 'sheet', 'late', 'stop', 'error', 'csv'])(
  '§85 clears old totals and stops local computation on %s',
  async (why) => {
    const { db, env } = await harness()
    const xlsx = why !== 'csv'
    const body = xlsx
      ? 'シート\t"明細"\nB2\t数値\t100.01\nB3\t数値\t0.09\nシート\t"予備"\nB2\t数値\t8'
      : '商品,金額\n甲,100.01\n乙,0.09'
    await db.files.add({ id: 'fixture', title: '明細表', createdAt: 123, bytes: new TextEncoder().encode(body).length })
    await db.fileBodies.add({ id: 'fixture', body, ...(xlsx ? { kind: 'xlsx' as const } : {}) })
    env.nav.selectTab('sessions')
    await settle()
    await click($('[data-testid=files-open]'))
    await vi.waitFor(() => expect($('[data-testid=file-row]')).toBeTruthy())
    await click($('[data-testid=file-row]'))
    await vi.waitFor(() => expect($('[data-testid=file-text]').textContent).toContain('100.01'))
    const terminate = vi.fn(),
      postMessage = vi.fn()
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
      await click(el('open'))
      if (xlsx)
        expect([...el('sheet').querySelectorAll('ion-select-option')].map((o) => o.textContent)).toEqual([
          '1　明細',
          '2　予備',
        ])
      await input(el('range'), 'B2:B3')
      expect(postMessage).not.toHaveBeenCalled()
      if (why === 'csv') vi.stubGlobal('AbortSignal', { any: undefined })
      await click(el('run'))
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce())
      expect(postMessage.mock.calls[0]?.[0]).toEqual({ body, range: 'B2:B3', ...(xlsx ? { sheet: '明細' } : {}) })
      if (why === 'late' || why === 'stop') {
        const old = worker
        const reply = old.onmessage!
        if (why === 'late') await ion(el('sheet'), 'ionChange', { value: '予備' })
        else await click(el('run'))
        expect(terminate).toHaveBeenCalledOnce()
        await click(el('run'))
        expect(postMessage.mock.calls[1]?.[0].sheet).toBe(why === 'late' ? '予備' : '明細')
        reply.call(old, new MessageEvent('message', { data: { total: '999', count: 2, ignored: 0 } }))
        await settle()
        expect(top().querySelector('[data-testid=sum-result]')).toBeNull()
        worker.onmessage?.(new MessageEvent('message', { data: { total: '8', count: 1, ignored: 0 } }))
        await vi.waitFor(() => expect(el('result').textContent).toContain('合計 8'))
        if (why === 'late') expect(el('result').textContent).toContain('2　予備')
        expect(terminate).toHaveBeenCalledTimes(2)
        return
      }
      if (why === 'delete') await deleteAllData(db)
      if (why === 'switch') env.nav.selectTab('settings')
      if (why === 'pagehide') window.dispatchEvent(new Event('pagehide'))
      if (['switch', 'pagehide', 'delete'].includes(why))
        await vi.waitFor(() => expect(terminate).toHaveBeenCalledOnce())
      if (why === 'error') worker.onerror?.(new ErrorEvent('error', { message: 'sensitive-error' }))
      else worker.onmessage?.(new MessageEvent('message', { data: { total: '100.1', count: 2, ignored: 0 } }))
      await vi.waitFor(() => expect(terminate).toHaveBeenCalledOnce())
      await settle()
      if (why === 'edit' || why === 'csv' || why === 'sheet') {
        expect(el('result').textContent).toContain('100.1')
        expect(el('result').textContent).toContain('B2:B3')
        expect(el('result').textContent).toContain('明細表')
        if (why === 'sheet') await ion(el('sheet'), 'ionChange', { value: '予備' })
        else await input(el('range'), 'B2')
      } else if (why === 'error') {
        expect(top().textContent).not.toContain('sensitive-error')
        expect(el('error').textContent).toBeTruthy()
      }
      expect(top().textContent).not.toContain('100.1')
      expect((await db.fileBodies.get('fixture'))?.body).toBe(why === 'delete' ? undefined : body)
    } finally {
      vi.unstubAllGlobals()
    }
  },
)
