// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { $, byText, click, configured, harness, input, settle, top } from './helpers/ui'

it.each(['answer', 'cover', 'stale', 'pending'])('search and ask from the phone %s', async (kind) => {
  vi.stubGlobal('origin', 'https://app.invalid')
  const request = vi.fn().mockImplementation(async () =>
    Response.json({
      result: true,
      items: [
        { link: 'https://example.org/visit', title: '訪問先', excerpt: '木曜です' },
        { link: 'https://other.invalid', title: '無関係', excerpt: '水曜日' },
      ],
    }),
  )
  vi.stubGlobal('fetch', request)
  try {
    const row = {
      service: 'raindrop' as const,
      origin: 'https://api.raindrop.io',
      apiKey: 'synthetic-bookmark-key',
      revision: crypto.randomUUID(),
    }
    const { env, kv } = await harness(configured({ bookmarks: { raindrop: row, karakeep: null } }))
    const ask = vi
      .fn<NonNullable<typeof env.controller.askPhone>>()
      .mockResolvedValue({ turn: { question: 'いつですか', answer: { text: '木曜日です' } } })
    env.controller.askPhone = ask
    env.nav.selectTab('ask')
    await settle()
    await click($('[data-testid=chat-open]'))
    await input($('[data-testid=chat-input]'), 'いつですか')
    await click($('[data-testid=bookmark-raindrop]'))
    await input($('ion-input[label="検索語"]'), '訪問')
    expect(request).not.toHaveBeenCalled()
    if (kind === 'pending') request.mockImplementationOnce(() => new Promise(() => {}))
    await click(byText('ブックマークを検索', 'ion-button'))
    if (kind === 'pending') {
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
      const signal = (request.mock.calls[0] as unknown as [string, RequestInit])[1].signal
      expect(signal?.aborted).toBe(false)
      top().dispatchEvent(new Event('ionViewWillLeave'))
      await settle()
      expect(signal?.aborted).toBe(true)
      expect(ask).not.toHaveBeenCalled()
      return
    }
    await vi.waitFor(() => expect(top().textContent).toContain('訪問先'))
    expect(request).toHaveBeenCalledOnce()
    expect(new URL(request.mock.calls[0]![0]).searchParams.get('search')).toBe('訪問')
    await click($('ion-item[button]'))
    expect(top().textContent).not.toContain('無関係')
    expect(ask).not.toHaveBeenCalled()
    if (kind === 'cover') {
      top().dispatchEvent(new Event('ionViewWillLeave'))
      await settle()
      expect(top().textContent).not.toContain('訪問先')
      return
    }
    if (kind === 'stale') vi.spyOn(kv, 'get').mockResolvedValueOnce('')
    await click(byText('資料と質問を送信', 'ion-button'))
    if (kind === 'stale') {
      await vi.waitFor(() => expect(top().textContent).toContain('設定を確認できません'))
      expect(ask).not.toHaveBeenCalled()
      return
    }
    await vi.waitFor(() => expect(top().textContent).toContain('木曜日です'))
    expect(ask).toHaveBeenCalledOnce()
    const { settings, ...sent } = ask.mock.calls[0]![0]
    expect(sent).toEqual({ question: 'いつですか', previous: [], bookmark: { title: '訪問先', content: '木曜です' } })
    expect($('a').getAttribute('href')).toBe('https://example.org/visit')
  } finally {
    vi.unstubAllGlobals()
  }
})
