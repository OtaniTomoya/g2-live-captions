// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { modelFiles, revision } from '../src/stt/model'
import { $, click, configured, disabled, harness, ion, settle, top } from './helpers/ui'

afterEach(() => vi.unstubAllGlobals())
async function page(privateMode = false) {
  const h = await harness(configured({ privateMode }))
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-stt]'))
  await click($('[data-testid=nav-model]'))
  await vi.waitFor(() => expect(top().textContent).toContain('未取得'))
  return h
}
it('does not auto-fetch and disables private downloads', async () => {
  const get = vi.fn()
  vi.stubGlobal('fetch', get)
  await page(true)
  expect(disabled($('[data-testid=get-model]'))).toBe(true)
  expect(get).not.toHaveBeenCalled()
})
it.each(['tab', 'cancel', 'hide'])('stops a requested download on %s', async (why) => {
  const get = vi.fn((_path: string, _opts: RequestInit) => new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', get)
  const h = await page()
  expect(get).not.toHaveBeenCalled()
  await click($('[data-testid=get-model]'))
  await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1))
  if (why === 'tab') h.env.nav.selectTab('home')
  if (why === 'cancel') await click($('[data-testid=cancel-model]'))
  if (why === 'hide') window.dispatchEvent(new Event('pagehide'))
  expect(get.mock.calls[0]?.[1].signal?.aborted).toBe(true)
})
it('requires confirmation for removal', async () => {
  const h = await page()
  await h.db.speechFiles.bulkPut(modelFiles.map((f) => ({ path: f.path, bytes: new ArrayBuffer(1) })))
  await h.db.speechModel.put({ id: 'state', revision })
  await vi.waitFor(() => expect(top().textContent).toContain('保存済み'))
  h.overlays.confirmAnswers.push(false, true)
  await click($('[data-testid=remove-model]'))
  expect(await h.db.speechModel.count()).toBe(1)
  await click($('[data-testid=remove-model]'))
  await vi.waitFor(() => expect(top().textContent).toContain('未取得'))

  await h.db.speechFiles.bulkPut(modelFiles.map((f) => ({ path: f.path, bytes: new ArrayBuffer(1) })))
  await h.db.speechModel.put({ id: 'state', revision })
  await vi.waitFor(() => expect(top().textContent).toContain('保存済み'))
  expect(top().textContent).not.toContain('モデルを削除しました')
})
it('blocks repeated attempts after a quota failure and allows a space recheck', async () => {
  const h = await page()
  const estimate = vi.fn(async () => ({ usage: 0, quota: 1 }))
  vi.stubGlobal('navigator', { storage: { estimate } })
  await click($('[data-testid=get-model]'))
  await vi.waitFor(() => expect(top().textContent).toContain('空き容量が足りません'))
  expect(disabled($('[data-testid=get-model]'))).toBe(true)
  let done!: () => void
  estimate.mockImplementation(
    () =>
      new Promise((resolve) => {
        done = () => resolve({ usage: 0, quota: 100000000 })
      }),
  )
  const button = $('[data-testid=recheck-model]')
  button.click()
  button.click()
  await settle()
  expect(estimate).toHaveBeenCalledTimes(2)
  expect(disabled(button)).toBe(true)
  done()
  await vi.waitFor(() => expect(disabled($('[data-testid=get-model]'))).toBe(false))
  expect(top().textContent).not.toContain('空き容量が足りません')
})

it('offers repair when a file is missing without reading model bodies', async () => {
  const h = await page()
  await h.db.speechModel.put({ id: 'state', revision })
  await vi.waitFor(() => expect(top().textContent).toContain('一部のファイルがありません'))
  expect(disabled($('[data-testid=get-model]'))).toBe(false)
  await click($('[data-testid=remove-model]'))
  await vi.waitFor(() => expect(top().textContent).toContain('未取得'))
})

it('tests local compatibility explicitly and reports a corrupt file without network calls', async () => {
  const get = vi.fn()
  vi.stubGlobal('fetch', get)
  const h = await page()
  await h.db.speechFiles.bulkPut(modelFiles.map((f) => ({ path: f.path, bytes: new ArrayBuffer(1) })))
  await h.db.speechModel.put({ id: 'state', revision })
  await vi.waitFor(() => expect(top().textContent).toContain('保存済み'))
  expect(top().textContent).not.toContain('処理できません')
  await click($('[data-testid=probe-model]'))
  await vi.waitFor(() => expect(top().textContent).toContain('端末内で処理できませんでした'))
  expect(get).not.toHaveBeenCalled()
})

it('requires an installed model, keeps cloud settings and requires confirmation before resuming uploads', async () => {
  const h = await page()
  expect(disabled($('[data-testid=use-local]'))).toBe(true)
  const before = h.store.get().settings
  await h.db.speechFiles.bulkPut(modelFiles.map((f) => ({ path: f.path, bytes: new ArrayBuffer(1) })))
  await h.db.speechModel.put({ id: 'state', revision })
  await vi.waitFor(() => expect(disabled($('[data-testid=use-local]'))).toBe(false))
  await ion($('[data-testid=local-language]'), 'ionChange', { value: 'en' })
  await click($('[data-testid=use-local]'))
  await vi.waitFor(() => expect(h.store.get().settings.localSpeech).toBe('en'))
  await h.db.speechModel.clear()
  await settle()
  h.overlays.confirmAnswers.push(false, true)
  await click($('[data-testid=use-cloud]'))
  expect(h.store.get().settings.localSpeech).toBe('en')
  await click($('[data-testid=use-cloud]'))
  await vi.waitFor(() => expect(h.store.get().settings.localSpeech).toBeNull())
  expect(h.store.get().settings.sttProviders).toEqual(before.sttProviders)
  expect(h.store.get().settings.activeSttId).toEqual(before.activeSttId)
})
it('distinguishes a saved provider from the active on-device recognizer', async () => {
  const h = await harness(configured({ localSpeech: 'ja' }))
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-stt]'))
  expect(top().querySelector('[aria-label="使用中"]')).toBeNull()
  await click($('[data-record]'))
  expect($('[data-testid=select-provider]').textContent).toContain('外部に戻したとき')
  expect(disabled($('[data-testid=test-provider]'))).toBe(true)
})

it('requires a model and explicit consent for automatic return to paid recognition (§117)', async () => {
  const h = await page()
  expect(disabled($('[data-testid=use-fallback]'))).toBe(true)
  const before = h.store.get().settings
  await h.db.speechFiles.bulkPut(modelFiles.map((f) => ({ path: f.path, bytes: new ArrayBuffer(1) })))
  await h.db.speechModel.put({ id: 'state', revision })
  await vi.waitFor(() => expect(disabled($('[data-testid=use-fallback]'))).toBe(false))
  await ion($('[data-testid=local-language]'), 'ionChange', { value: 'en' })
  h.overlays.confirmAnswers.push(false, true)
  await click($('[data-testid=use-fallback]'))
  expect(h.store.get().settings).toEqual(before)
  await click($('[data-testid=use-fallback]'))
  await vi.waitFor(() => expect(h.store.get().settings).toMatchObject({ ...before, fallbackSpeech: 'en' }))
  await click($('[data-testid=use-local]'))
  await vi.waitFor(() =>
    expect(h.store.get().settings).toMatchObject({ ...before, localSpeech: 'en', fallbackSpeech: null }),
  )
  expect(top().querySelector('[data-testid=use-fallback]')).toBeNull()
})
it.each([true, false])('keeps the voice model page independent, private mode %s', async (privateMode) => {
  const get = vi.fn((_path: string, _opts: RequestInit) => new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', get)
  const h = await harness(configured({ privateMode }))
  h.env.nav.selectTab('settings')
  await settle()
  await click($('[data-testid=nav-voice]'))
  await vi.waitFor(() => expect(top().textContent).toContain('未取得'))
  expect(top().textContent).toContain('WeSpeaker')
  expect(top().textContent).toContain('約28 MB')
  expect(top().textContent).not.toContain('話す言語')
  expect(get).not.toHaveBeenCalled()
  expect(disabled($('[data-testid=get-model]'))).toBe(privateMode)
  if (privateMode) return
  await click($('[data-testid=get-model]'))
  await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(1))
  h.env.nav.selectTab('home')
  expect(get.mock.calls[0]?.[1].signal?.aborted).toBe(true)
})
