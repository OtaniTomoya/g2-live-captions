// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { deleteAllData } from '../src/db'
import { extractMemory } from '../src/memory-extract'
import { $, click, harness, input, settle, top } from './helpers/ui'

const el = (name: string) => $(`[data-testid=${name}]`)
it.each(['merge', 'separate', 'erase', 'cancel', 'hidden', 'settings', 'secret', 'stale'])(
  'reviews local import and checks %s',
  async (mode) => {
    const { env, db } = await harness()
    const settings = mode === 'settings'
    env.nav.selectTab(settings ? 'settings' : 'memory')
    await settle()
    await click(el(settings ? 'nav-memory-import' : 'memory-import'))
    await vi.waitFor(() => expect(top().textContent).toContain('ファイルを選ぶ'))
    const terminate = vi.fn(),
      post = vi.fn()
    vi.stubGlobal(
      'Worker',
      class {
        terminate = terminate
        onmessage!: (e: { data: unknown }) => void
        postMessage({ source, format }: { source: string; format: 'md' }) {
          post()
          if (mode !== 'cancel') this.onmessage({ data: extractMemory(source, format) })
        }
      },
    )
    const picker = el('memory-file')
    const secret = 'a'.repeat(40)
    const file = new File(
      [mode === 'secret' ? '# People\n- ' + secret : '# People\n- 青葉：営業\n- 青 葉：東口\n# Tasks\n- [x] 確認'],
      '例.md',
    )
    const hidden = vi.spyOn(document, 'hidden', 'get')
    try {
      if (mode === 'hidden') {
        hidden.mockReturnValue(true)
        document.dispatchEvent(new Event('visibilitychange'))
        await settle()
      }
      Object.defineProperty(picker, 'files', { configurable: true, value: [file] })
      picker.dispatchEvent(new Event('change', { bubbles: true }))
      if (mode === 'hidden') {
        await settle()
        expect(post).not.toHaveBeenCalled()
        hidden.mockReturnValue(false)
        document.dispatchEvent(new Event('visibilitychange'))
      }
      if (mode === 'secret') {
        await vi.waitFor(() => expect(top().textContent).toContain('認証情報'))
        expect(top().textContent).not.toContain(secret)
        expect(post).not.toHaveBeenCalled()
        return
      }
      if (mode === 'cancel') {
        await vi.waitFor(() => expect(post).toHaveBeenCalledOnce())
        env.nav.selectTab('home')
        await vi.waitFor(() => expect(terminate).toHaveBeenCalledOnce())
        expect(await db.cards.count()).toBe(0)
        return
      }
      await vi.waitFor(() => expect(el('import-choice')).toBeTruthy())
      expect(top().textContent).toContain('見送り1件')
      await click(top().querySelectorAll<HTMLElement>('[data-testid=import-choice]')[1]!)
      if (mode === 'separate')
        await click([...top().querySelectorAll<HTMLElement>('ion-button')].find((e) => e.textContent === '別件で追加')!)
      else await click(el('import-merge'))
      await click(el('import-review'))
      expect(await db.cards.count()).toBe(0)
      expect(await db.tasks.count()).toBe(0)
      if (mode === 'erase' || mode === 'stale') {
        if (mode === 'erase') await deleteAllData(db)
        else await db.cards.add({ kind: '人物', title: '青葉', body: '別件', id: 'one', version: 'v1', updatedAt: 1 })
        await vi.waitFor(() => expect(top().querySelector('[data-testid=import-save]')).toBeNull())
        expect(await db.tasks.count()).toBe(0)
        return
      }
      await click(el('import-save'))
      await vi.waitFor(() => expect(top().textContent).toContain('件を保存しました'))
      expect((await db.tasks.toArray())[0]?.status).toBe('done')
      expect(await db.cards.count()).toBe(mode === 'separate' ? 2 : 1)
      if (mode !== 'separate') expect((await db.cards.toArray())[0]?.body).toBe('営業\n東口')
      if (settings) return
      env.nav.pop()
      await vi.waitFor(() => expect(el('person-row')).toBeTruthy())
      if (mode === 'separate') {
        await click(el('duplicates'))
        expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(2)
      }
      await input(el('memory-input'), '東口')
      expect(top().querySelectorAll('[data-testid=person-row]')).toHaveLength(1)
      await click(el('person-row'))
      await vi.waitFor(() => expect(top().textContent).toContain('取り込んだ記録'))
    } finally {
      hidden.mockRestore()
      vi.unstubAllGlobals()
    }
  },
)
it('hides import matches after retention failure', async () => {
  const { db, env } = await harness()
  env.nav.selectTab('settings')
  await settle()
  await click(el('nav-memory-import'))
  await vi.waitFor(() => expect(top().textContent).toContain('ファイルを選ぶ'))
  db.retentionChanges.dispatchEvent(new Event('failed'))
  await settle()
  expect(top().textContent).toContain('記録を読み込めません')
})
it.each(['lock', 'version', 'delete', 'erase'])('keeps unsaved card edits after %s', async (reason) => {
  const { db, env } = await harness()
  await db.cards.add({ id: 'a', kind: '人物', title: '青葉', body: '旧', version: 'v', updatedAt: 10 })
  env.nav.selectTab('memory')
  await vi.waitFor(() => expect(el('person-row')).toBeTruthy())
  await click(el('person-row'))
  await vi.waitFor(() => expect(top().querySelector('ion-textarea')).toBeTruthy())
  await input($('ion-textarea'), '下書き')
  if (reason === 'lock') {
    window.dispatchEvent(new Event('pagehide'))
    await settle()
    window.dispatchEvent(new Event('pageshow'))
  } else if (reason === 'delete') await db.cards.delete('a')
  else if (reason === 'erase') {
    await deleteAllData(db)
    await vi.waitFor(() => expect(top().querySelector('ion-textarea')).toBeNull())
    return
  } else await db.cards.update('a', { version: 'v2', body: '別編集' })
  await settle()
  await vi.waitFor(() => expect($('ion-textarea')).toBeTruthy())
  expect(($('ion-textarea') as HTMLElement & { value?: string }).value ?? $('ion-textarea').getAttribute('value')).toBe(
    '下書き',
  )
  if (reason !== 'lock') expect(top().textContent).toContain('変更されています')
})
