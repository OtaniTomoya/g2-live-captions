// @vitest-environment happy-dom
import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentEdit } from '../src/agent'
import { AGENT_ORIGINS } from '../src/providers'
import { $, byText, click, configured, harness, input, ion, settle, top } from './helpers/ui'

const id = crypto.randomUUID()
const row = {
  id,
  kind: 'model' as const,
  label: '試験',
  model: 'example',
  endpoint: agentEdit(undefined, 'model', 'https://api.openai.com', 'synthetic-first'),
}
async function open(privateMode = false) {
  const h = await harness({ ...configured(), agents: [row], defaultAgentId: id, privateMode, commands: [] })
  h.env.nav.selectTab('home')
  await settle()
  await click($('[data-testid=terminal]'))
  return h
}
const press = (name: string) => click(byText(name, 'ion-button'))
afterEach(() => vi.restoreAllMocks())
describe('§121 Terminal', () => {
  it('requires separate consent even for saved commands, then renders only plain text', async () => {
    const h = await open()
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () =>
          new Response(
            'data: ' +
              JSON.stringify({ choices: [{ index: 0, delta: { content: '<b>回答</b>' }, finish_reason: 'stop' }] }) +
              '\n\ndata: [DONE]\n\n',
            { headers: { 'Content-Type': 'text/event-stream' } },
          ),
      )
    await input($('ion-textarea'), '前半\n後半')
    await press('指示を登録（0/20）')
    expect(h.store.get().settings.commands).toEqual(['前半\n後半'])
    await press('確認')
    expect(top().textContent).toContain('前半\n後半')
    expect(top().textContent).toContain(row.endpoint.baseUrl)
    await press('中止')
    expect(send).not.toHaveBeenCalled()
    await press('送信内容を確認')
    await press('この内容で送信')
    await vi.waitFor(() => expect(top().textContent).toContain('<b>回答</b>'))
    expect(top().querySelector('b')).toBeNull()
    expect(send).toHaveBeenCalledOnce()
    await press('削除')
    expect(h.store.get().settings.commands).toEqual([])
  })
  it.each(['settings', 'leave', 'timeout'])('refuses a stale approval on %s', async (cause) => {
    const h = await open(true)
    const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response())
    expect(top().textContent).toContain('登録できません')
    await input($('ion-textarea'), '質問')
    const timeout = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal)
    await press('送信内容を確認')
    const approve = byText('この内容で送信', 'ion-button')
    if (cause === 'settings') await h.store.update((s) => ({ ...s, agents: [] }))
    if (cause === 'leave') h.env.nav.selectTab('settings')
    if (cause === 'timeout') timeout.abort()
    await click(approve)
    expect(send).not.toHaveBeenCalled()
    expect(await h.db.usage.count()).toBe(0)
  })
})

it('§121 clears reachability when switching destination and uses only the new credential', async () => {
  const h = await open()
  const other = {
    ...row,
    id: crypto.randomUUID(),
    label: '別の接続',
    endpoint: agentEdit(undefined, 'model', 'https://api.groq.com/openai/v1', 'synthetic-second'),
  }
  await h.store.update((s) => ({ ...s, agents: [row, other] }))
  await settle()
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'example' }] }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
  await press('接続を確認')
  expect(top().textContent).toContain('一覧取得済み')
  await ion($('ion-select[label="接続先"]'), 'ionChange', { value: other.id })
  expect(top().textContent).toContain('未確認')
  expect(send).toHaveBeenCalledOnce()
  await input($('ion-textarea'), '質問')
  await press('送信内容を確認')
  expect(top().textContent).toContain(other.endpoint.baseUrl)
  await press('この内容で送信')
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  const [url, init] = send.mock.calls[1]!
  expect(url).toBe(other.endpoint.baseUrl + '/chat/completions')
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-second')
  expect(top().textContent).not.toContain('synthetic-')
})

it('§121 double approval dispatches once and failure requires fresh confirmation', async () => {
  const h = await open()
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('synthetic-first'))
  await input($('ion-textarea'), '質問')
  await press('送信内容を確認')
  const approve = byText('この内容で送信', 'ion-button')
  await Promise.all([click(approve), click(approve)])
  await vi.waitFor(() => expect(top().textContent).toContain('実行結果は不明'))
  expect(top().textContent).not.toContain('synthetic-first')
  await press('送信内容を確認')
  await click(approve)
  expect(top().textContent).toContain('この内容で送信')
  await press('中止')
  expect(send).toHaveBeenCalledOnce()
  expect((await h.db.usage.toArray())[0]?.llmCalls).toBe(1)
})
it('§121 never shows completion for an interrupted response and leaves the page usable', async () => {
  await open()
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            const frame = { choices: [{ index: 0, delta: { content: '途中の回答' }, finish_reason: null }] }
            c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'))
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  )
  await input($('ion-textarea'), '質問')
  await press('送信内容を確認')
  await press('この内容で送信')
  await vi.waitFor(() => expect(top().textContent).toContain('途中の回答'))
  await press('中止')
  expect(top().textContent).toContain('受信を停止')
  expect(top().textContent).not.toContain('回答を受信しました')
  expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  await press('送信内容を確認')
  await press('中止')
  expect(send).toHaveBeenCalledOnce()
})

it('clears the previous probe notice when sending a command with uncertain outcome', async () => {
  await open()
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'example' }] }))
    .mockRejectedValueOnce(new Error())
  await press('接続を確認')
  expect(top().textContent).toContain('送っていません')
  await input($('ion-textarea'), '質問')
  await press('送信内容を確認')
  await press('この内容で送信')
  await vi.waitFor(() => expect(top().textContent).toContain('実行結果は不明'))
  expect(top().textContent).not.toContain('送っていません')
})

describe('§126 phone command replies on the lens', () => {
  function response() {
    const data = { choices: [{ index: 0, delta: { content: '受信しました' }, finish_reason: 'stop' }] }
    return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  }

  it.each(['send', 'settings'])(
    '§128 keeps Ask separate from the default and discards stale confirmation on %s',
    async (state) => {
      const h = await harness({ ...configured(), agents: [row], defaultAgentId: null, commands: ['登録済み'] })
      h.env.nav.selectTab('ask')
      await settle()
      await click($('[data-testid=chat-open]'))
      const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response())
      await input($('[data-testid=chat-input]'), '未送信の下書き')
      const change = (value: string) => ion($('[data-testid=ask-destination]'), 'ionChange', { value })
      await change(id)
      expect(h.store.get().settings.askAgentId).toBe(id)
      expect(h.store.get().settings.defaultAgentId).toBeNull()
      expect(top().querySelector('[data-testid=chat-attach]')).toBeNull()
      expect(top().textContent).not.toContain('登録済み')
      expect($('ion-textarea').getAttribute('value')).toBe('')
      await input($('ion-textarea'), '今回だけ')
      await press('送信内容を確認')
      expect(top().textContent).toContain(row.endpoint.baseUrl)
      expect(send).not.toHaveBeenCalled()
      const approve = byText('この内容で送信', 'ion-button')
      if (state === 'settings') {
        await h.store.update((s) => ({ ...s, askAgentId: null }))
        await settle()
        await click(approve)
        expect(send).not.toHaveBeenCalled()
      } else {
        await click(approve)
        await vi.waitFor(() => expect(top().textContent).toContain('受信しました'))
        expect(send).toHaveBeenCalledOnce()
        expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body)).messages).toEqual([
          { role: 'user', content: '今回だけ' },
        ])
        await change('')
        expect(top().textContent).not.toContain('受信しました')
      }
      expect(h.store.get().settings.askAgentId).toBeNull()
      expect(top().querySelector('[data-testid=chat-input]')).not.toBeNull()
    },
  )
  it.each(['idle', 'busy', 'private'])('keeps a complete phone answer when %s', async (state) => {
    const h = await open(state === 'private')
    const showAgentAnswer = vi.fn(() => state === 'idle')
    Object.assign(h.controller, { showAgentAnswer })
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response())
    await input($('ion-textarea'), '確認')
    await press('送信内容を確認')
    if (state !== 'private') expect(top().textContent).toContain('待機中のグラス')
    await press('この内容で送信')
    await vi.waitFor(() => expect(top().textContent).toContain('回答を受信しました'))
    expect(top().textContent).toContain('受信しました')
    expect(send).toHaveBeenCalledOnce()
    if (state === 'private') expect(showAgentAnswer).not.toHaveBeenCalled()
    else expect(showAgentAnswer).toHaveBeenCalledExactlyOnceWith(h.store.get().settings, id, '受信しました')
  })
  it.each(['idle', 'busy', 'leave', 'settings', 'cancel'])(
    'requires idle glasses and explicit test approval: %s',
    async (state) => {
      const h = await harness(configured({ agents: [row] }))
      const showAgentAnswer = vi.fn(() => true)
      Object.assign(h.controller, { canShowAgentAnswer: () => state !== 'busy', showAgentAnswer })
      h.env.nav.selectTab('settings')
      await settle()
      await click($('[data-testid=nav-agents]'))
      let resolve!: (r: Response) => void
      const pending = new Promise<Response>((r) => {
        resolve = r
      })
      const send = vi.spyOn(globalThis, 'fetch').mockImplementation(() => pending)
      const test = () => click(byText('グラスにテスト送信', 'ion-item'))
      h.overlays.confirmAnswers.push(false, true)
      await test()
      expect(send).not.toHaveBeenCalled()
      await test()
      if (state === 'busy') {
        expect(send).not.toHaveBeenCalled()
        expect(showAgentAnswer).not.toHaveBeenCalled()
        return
      }
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
      expect(h.overlays.confirmMessages.at(-1)).toContain(row.endpoint.baseUrl)
      const body = JSON.parse(String(send.mock.calls[0]?.[1]?.body))
      expect(body.messages).toEqual([{ role: 'user', content: '「受信しました」とだけ返信してください。' }])
      if (state === 'cancel') {
        await press('中止')
        await vi.waitFor(() => expect(top().textContent).toContain('受信を停止'))
      }
      if (state === 'leave') h.env.nav.selectTab('home')
      if (state === 'settings') await h.store.update((s) => ({ ...s, agents: [] }))
      await settle()
      resolve(response())
      if (state === 'idle') {
        await vi.waitFor(() =>
          expect(showAgentAnswer).toHaveBeenCalledExactlyOnceWith(h.store.get().settings, id, '受信しました'),
        )
      } else {
        await vi.waitFor(() => expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true))
        expect(showAgentAnswer).not.toHaveBeenCalled()
      }
      expect(send).toHaveBeenCalledOnce()
    },
  )
})

it('§128 restores the visible Ask destination after a failed change', async () => {
  const h = await harness({ ...configured(), agents: [row], askAgentId: id })
  h.env.nav.selectTab('ask')
  await settle()
  await click($('[data-testid=chat-open]'))
  const select = $('[data-testid=ask-destination]') as HTMLSelectElement
  vi.spyOn(h.store, 'update').mockRejectedValueOnce(new Error())
  await ion(select, 'ionChange', { value: '' })
  expect(top().textContent).toContain('処理できませんでした')
  expect(h.store.get().settings.askAgentId).toBe(id)
  expect(select.value).toBe(id)
})

it.each([
  ['使い方 字幕の幅', 'グラス表示'],
  ['ﾂｶｲｶﾀ 未知の項目', '見つかりません'],
])('§128 keeps %s local with an agent selected', async (text, result) => {
  const h = await harness({ ...configured(), agents: [row], askAgentId: id })
  h.env.nav.selectTab('ask')
  await settle()
  await click($('[data-testid=chat-open]'))
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error())
  await input($('ion-textarea'), text)
  await press('使い方を表示')
  expect($('[data-testid=guide-results]').textContent).toContain(result)
  expect(top().textContent).not.toContain('この内容で送信')
  expect(send).not.toHaveBeenCalled()
})

describe('§129 Hermes on the phone', () => {
  const previous = AGENT_ORIGINS.hermes
  const origin = 'https://assistant.invalid'
  afterEach(() => {
    AGENT_ORIGINS.hermes = previous
    vi.unstubAllGlobals()
  })
  async function hermes(ask: boolean, privateMode = false) {
    vi.stubGlobal('origin', 'https://app.invalid')
    AGENT_ORIGINS.hermes = new Set([origin])
    const agent = {
      ...row,
      kind: 'hermes' as const,
      model: '',
      endpoint: agentEdit(undefined, 'hermes', origin, 'synthetic-hermes'),
    }
    const h = await harness({
      ...configured(),
      agents: [agent],
      defaultAgentId: id,
      askAgentId: ask ? id : null,
      privateMode,
    })
    h.env.nav.selectTab(ask ? 'ask' : 'home')
    await settle()
    await click($(ask ? '[data-testid=chat-open]' : '[data-testid=terminal]'))
    return h
  }
  const list = () =>
    Response.json({
      has_more: false,
      data: [
        { id: 'first', title: '企画' },
        { id: 'second', title: '企画' },
      ],
    })
  it.each(['ask', 'terminal', 'leave'])('binds confirmation to the selected remote thread in %s', async (mode) => {
    const h = await hermes(mode === 'ask')
    const frame = (event: string) =>
      'event: ' +
      event +
      '\ndata: ' +
      JSON.stringify({ session_id: 'second', run_id: 'r', message_id: 'm', content: '次の予定' }) +
      '\n\n'
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(Response.json({ session_id: 'second', data: [{ role: 'user', content: '前の予定' }] }))
      .mockResolvedValueOnce(
        new Response(frame('assistant.completed') + frame('run.completed'), {
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      )
    await press('スレッド一覧を取得')
    await click(byText('企画second', 'ion-item'))
    expect(top().textContent).toContain('前の予定')
    await input($('ion-textarea'), '日付は？')
    await press('送信内容を確認')
    expect(top().textContent).toContain('second')
    expect(top().textContent).not.toContain('first')
    expect(send).toHaveBeenCalledTimes(2)
    if (mode === 'leave') {
      const approve = byText('この内容で送信', 'ion-button')
      h.env.nav.selectTab('ask')
      await settle()
      await click(approve)
      h.env.nav.selectTab('home')
      await settle()
      expect(top().textContent).not.toContain('second')
      expect(send).toHaveBeenCalledTimes(2)
      return
    }
    await press('この内容で送信')
    await vi.waitFor(() => expect(top().textContent).toContain('次の予定'))
    expect(send).toHaveBeenLastCalledWith(
      origin + '/api/sessions/second/chat/stream',
      expect.objectContaining({ body: '{"input":"日付は？"}' }),
    )
    send.mockResolvedValueOnce(list())
    await press('スレッド一覧を取得')
    await press('一覧を閉じる')
    expect(top().textContent).toContain('second')
    expect(top().textContent).toContain('次の予定')
    await press('単発に戻る')
    expect(top().textContent).not.toContain('second')
  })
  it('keeps a standalone Hermes draft and answer across backgrounding', async () => {
    const h = await hermes(false)
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"index":0,"delta":{"content":"受信完了"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
      )
    await input($('ion-textarea'), '作業中')
    await press('送信内容を確認')
    await press('この内容で送信')
    await vi.waitFor(() => expect(top().textContent).toContain('受信完了'))
    window.dispatchEvent(new Event('pagehide'))
    await settle()
    expect(top().textContent).toContain('受信完了')
    expect($('ion-textarea').getAttribute('value')).toBe('作業中')
    expect(h.store.get().settings.defaultAgentId).toBe(id)
    expect(send).toHaveBeenCalledOnce()
  })
  it('creates only after confirmation', async () => {
    const h = await hermes(true)
    const send = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(Response.json({ session: { id: 'new123', title: '紹介' } }, { status: 201 }))
    await press('スレッド一覧を取得')
    await input($('ion-input[label="新しいスレッド名"]'), '紹介')
    h.overlays.confirmAnswers.push(false, true)
    await press('作成して選ぶ')
    expect(send).toHaveBeenCalledOnce()
    await press('作成して選ぶ')
    expect(send).toHaveBeenCalledTimes(2)
    expect(top().textContent).toContain('new123')
  })
  it('does not offer remote history in private mode', async () => {
    await hermes(false, true)
    expect(top().textContent).not.toContain('スレッド一覧を取得')
  })
})
