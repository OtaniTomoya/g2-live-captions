// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import type { LibraryReply, LibraryRequest } from '../src/library-call'
import { $, click, harness, input, settle, top } from './helpers/ui'

const el = (name: string) => $(`[data-testid=document-${name}]`)
it.each(['stop-search', 'stop-answer', 'ok', 'delete', 'pagehide', 'switch', 'single'])(
  '§86 reviews only selected passages and drops late replies on %s',
  async (mode) => {
    const { db, env } = await harness()
    const files = ['青葉は木曜', '青葉は金曜', 'a'.repeat(40)].map((body, i) => ({ body, id: String(i) }))
    if (mode === 'stop-search') for (let i = 3; i < 33; i++) files.push({ id: String(i), body: '追加' })
    const stop = () =>
      click([...top().querySelectorAll<HTMLElement>('ion-button')].find((b) => b.textContent === '中止')!)
    await db.files.bulkAdd(files.map(({ id }, i) => ({ id, title: '同じ資料名', createdAt: 30 - i, bytes: 50 })))
    await db.fileBodies.bulkAdd(files)
    let resolve!: (r: LibraryReply) => void
    const ask = vi.fn(
      (_request: LibraryRequest, _signal: AbortSignal) =>
        new Promise<LibraryReply>((done) => {
          resolve = done
        }),
    )
    env.controller.askLibrary = ask
    const worker = vi.fn()
    vi.stubGlobal(
      'Worker',
      class {
        onmessage!: (e: { data: unknown }) => void
        terminate() {}
        postMessage({ files: rows }: { files: { ordinal: number; body: string }[] }) {
          worker(rows)
          if (mode === 'stop-search') {
            if (worker.mock.calls.length === 1) this.onmessage({ data: 'more' })
            return
          }
          this.onmessage({
            data: {
              omitted: false,
              passages: rows.map(({ ordinal, body }) => ({ ordinal, position: 1, text: body, revision: false })),
            },
          })
        }
      },
    )
    try {
      env.nav.selectTab('sessions')
      await settle()
      await click($('[data-testid=files-open]'))
      await vi.waitFor(() => expect($('[data-testid=file-row]')).toBeTruthy())
      if (mode === 'single') {
        await click($('[data-testid=file-row]'))
        await vi.waitFor(() => expect($('[data-testid=file-ask]')).toBeTruthy())
        await click($('[data-testid=file-ask]'))
      } else await click($('[data-testid=library-ask]'))
      await vi.waitFor(() => expect(el('question')).toBeTruthy())
      await input(el('question'), '青葉はいつ？')
      await click(el('search'))
      if (mode === 'stop-search') {
        await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(2))
        expect(top().textContent).toContain('資料を検索中')
        await stop()
        await vi.waitFor(() => expect(top().textContent).toContain('中止しました'))
        return
      }
      await vi.waitFor(() => expect(el('choice')).toBeTruthy())
      expect(worker.mock.calls[0]?.[0]).toHaveLength(mode === 'single' ? 1 : 2)
      if (mode !== 'single') {
        expect(top().textContent).toContain('除外')
        await click(el('choice'))
      }
      await click(el('preview'))
      expect(ask).not.toHaveBeenCalled()
      const day = mode === 'single' ? '木曜' : '金曜'
      expect(el('choice').textContent).toContain(day)
      expect(top().querySelectorAll('[data-testid=document-choice]')).toHaveLength(1)
      await click(el('send'))
      expect(ask).toHaveBeenCalledOnce()
      const [req, signal] = ask.mock.calls[0]!
      expect(req.passages.map((p) => p.text)).toEqual(['青葉は' + day])
      if (mode === 'stop-answer') await stop()
      if (mode === 'pagehide') window.dispatchEvent(new Event('pagehide'))
      if (mode === 'switch') env.nav.selectTab('home')
      if (mode === 'delete') await db.files.delete('0')
      const aborted = !['ok', 'single'].includes(mode)
      await vi.waitFor(() => expect(signal.aborted).toBe(aborted))
      resolve({
        message: '回答',
        answer: [
          {
            text: '回答です',
            sources: [
              {
                ...req.passages[0]!,
                speaker: 'document',
                turn: 1,
                title: '同じ資料名',
                first: '1行目',
                last: '1行目',
                quote: day,
                start: 4,
                end: 5,
                repeated: false,
              },
            ],
          },
        ],
      })
      await settle()
      if (mode === 'stop-answer') expect(top().textContent).toContain('中止しました')
      if (aborted) expect(top().textContent).not.toContain('回答です')
      else expect(el('answer').textContent).toContain('「' + day + '」')
    } finally {
      vi.unstubAllGlobals()
    }
  },
)
