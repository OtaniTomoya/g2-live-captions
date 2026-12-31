import { liveQuery } from 'dexie'
import { createActor, createMachine, fromPromise } from 'xstate'
import { type Discovery, discoverChesly, listCheslyChats, listCheslyMessages } from '../chesly'
import { queryInbox } from '../chesly-inboxes'
import { type Chat, filterChats, type Inbox, spokenFilter } from '../chesly-messages'
import { type Recognition, recognition, type Settings, speechIssues } from '../config'
import { Dictation } from '../dictation'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { pagedLayout, roleInnerWidth } from '../glasses/layout'
import { readerPages } from '../glasses/reader-text'
import { READER as R } from '../glasses/strings'
import { fitLine, pageMarker, unsafeTranscript } from '../glasses/text'
import type { PcmFrame, SttEngine, SttEvent } from '../stt/types'
import { fmtDateTime } from '../ui/format'
import { agentLabel, printableAnswer } from './agent-reader'
import type { LifecycleDeps } from './controller'

const layout = pagedLayout('reader')
const width = roleInnerWidth(layout, 'main')
interface Voice {
  available(): boolean
  start(): Promise<boolean>
  stop(): Promise<boolean>
  create(record: Recognition, emit: (event: SttEvent) => void): SttEngine
}
type Item = { search?: boolean; lines: string[]; open?: () => void }
type View = { items: Item[]; at: number; back?: View; pages?: boolean }
type Account = Extract<Discovery, { accounts: unknown }>['accounts'][number]
type Deps = Pick<LifecycleDeps, 'db' | 'settingsCurrent' | 'getSettings'>
class InboxChanged extends Error {}
function fail(reason: Extract<Discovery, { error: unknown }>['error']): never {
  if (reason === 'changed') throw new InboxChanged()
  throw Error()
}
export class InboxReader {
  readonly sessionId = undefined
  private readonly job = new AbortController()
  private readonly settings: Settings
  private view: View = { items: [], at: 0 }
  private recording: Dictation | undefined
  private masked = false
  private readonly flow = createActor(
    createMachine({
      initial: 'idle',
      on: { dispose: '.disposed' },
      states: {
        idle: { on: { load: 'loading' } },
        loading: { on: { prepare: 'opening', done: 'idle' } },
        opening: {
          invoke: {
            src: fromPromise(async ({ signal }) => (await this.voice?.start()) && !signal.aborted && this.verify()),
            onDone: [
              { guard: ({ event }) => !!event.output && this.current(), target: 'recording' },
              { target: 'cancelling' },
            ],
            onError: 'cancelling',
          },
          on: { tap: 'cancelling', release: 'stopping' },
        },
        recording: {
          entry: () => {
            const record = recognition(this.settings)
            if (record) this.recording?.start((emit) => this.voice!.create(record, emit))
            else this.recording?.cancel()
          },
          on: { tap: { target: 'stopping', actions: () => this.recording?.finish() }, release: 'stopping' },
        },
        cancelling: { entry: () => this.recording?.cancel(), on: { release: 'stopping' } },
        stopping: { on: { done: 'idle' } },
        disposed: { type: 'final', entry: () => this.recording?.cancel() },
      },
    }),
  )
  private get busy() {
    return !this.flow.getSnapshot().matches('idle')
  }
  get capturing() {
    const state = this.flow.getSnapshot()
    return state.matches('opening') || state.matches('recording')
  }
  constructor(
    private deps: Deps,
    private show: (frame: Frame) => void,
    private exit: () => void,
    private voice?: Voice,
  ) {
    this.settings = deps.getSettings()
    this.flow.subscribe(() => this.draw())
    this.flow.start()
  }
  private current = () =>
    !this.job.signal.aborted &&
    !globalThis.document?.hidden &&
    this.settings === this.deps.getSettings() &&
    !this.settings.privateMode
  private verify = async () =>
    this.current() &&
    !!(await this.deps.settingsCurrent?.()) &&
    !(await this.deps.db.deletion.count()) &&
    this.current()
  private close = () => {
    if (!this.job.signal.aborted) {
      this.dispose()
      this.exit()
    }
  }
  open() {
    const { signal } = this.job
    if (signal.aborted) return
    if (globalThis.document?.hidden) return this.close()
    const timer = setTimeout(this.close, 300000)
    const sub = liveQuery(() => this.deps.db.deletion.count()).subscribe({
      next: (n) => {
        if (n) this.close()
      },
      error: this.close,
    })
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        sub.unsubscribe()
      },
      { once: true },
    )
    globalThis.window?.addEventListener('pagehide', this.close, { signal })
    globalThis.document?.addEventListener(
      'visibilitychange',
      () => {
        if (globalThis.document?.hidden) this.close()
      },
      { signal },
    )
    this.view = this.prompt()
    this.draw()
  }
  private prompt(): View {
    return {
      at: 0,
      items: [
        this.settings.chesly && !this.settings.privateMode
          ? {
              lines: ['受信箱', '接続中の受信箱を取得します', 'タップで取得'],
              open: () => this.load(() => this.accounts()),
            }
          : { lines: ['受信箱', 'スマホで接続と設定を確認'] },
      ],
    }
  }
  settingsChanged() {
    this.close()
  }
  dispose() {
    this.job.abort()
    this.flow.send({ type: 'dispose' })
    this.view = { at: 0, items: [] }
  }
  input(g: Gesture) {
    if (this.job.signal.aborted) return
    if (g.kind === 'longPress' || !this.current()) return this.close()
    if (g.kind === 'doubleClick') {
      if (this.busy || !this.view.back) return this.close()
      this.view = this.view.back
      return this.draw()
    }
    if (this.busy) {
      if (g.kind === 'click' && this.capturing) this.flow.send({ type: 'tap' })
      return
    }
    if (g.kind === 'click' && this.masked) return
    if (g.kind === 'click') return this.view.items[this.view.at]?.open?.()
    const next = this.view.at + (g.kind === 'scrollDown' ? 1 : -1)
    if (this.view.items[next]) {
      this.view.at = next
      this.draw()
    }
  }
  private async load(read: () => Promise<Item[]>, replace = false) {
    if (this.busy || !this.current()) return
    this.flow.send({ type: 'load' })
    try {
      const items = await read()
      if (!(await this.verify())) return this.close()
      const back = replace ? this.view.back : this.view
      this.view = {
        at: items[0]?.search ? 1 : 0,
        items: items.length ? items : [{ lines: ['表示できる項目がありません'] }],
        ...(back && { back }),
      }
    } catch (error) {
      if (!this.current()) return this.close()
      const lines =
        error instanceof InboxChanged
          ? ['受信箱または会話が変更されました', '2回で最初に戻る']
          : ['受信箱の取得に失敗しました', 'スマホで接続と許可を確認']
      this.view = { at: 0, items: [{ lines }], back: this.prompt() }
    } finally {
      this.flow.send({ type: 'done' })
    }
  }
  private get source() {
    return { settings: this.settings, current: this.current, verify: this.verify, signal: this.job.signal }
  }
  private label(value: string | null) {
    return value ? agentLabel(value, this.settings) || R.omitted : '名称なし'
  }
  private async accounts() {
    const linked = this.settings.chesly!
    const result = await discoverChesly({ ...this.source, token: linked.apiKey, expected: linked.owner })
    if ('error' in result) fail(result.error)
    return result.accounts
      .filter((a) => a.status === 'connected' && queryInbox.safeParse({ id: a.id, network: a.network }).success)
      .map((a) => ({
        lines: ['受信箱', ...this.identity(a)],
        open: () => this.load(() => this.chats(a)),
      }))
  }
  private identity(a: Account) {
    return [this.label(a.network), this.label(a.id.slice(-8)), this.label(a.display_name)]
  }
  private async chats(account: Account, cursor?: string): Promise<Item[]> {
    const inbox = { id: account.id, network: account.network }
    const result = await listCheslyChats({ ...this.source, mode: null, inbox }, cursor)
    if ('error' in result) fail(result.error)
    const { rows, next, excluded } = result.data
    const entry = (chat: Chat): Item => ({
      lines: [
        ...this.identity(account),
        (chat.type === 'dm' ? '個人' : 'グループ') + ' ' + this.label(chat.id.slice(-8)),
        this.label(chat.name),
        'タップで本文を取得',
        ...(excluded || next ? ['未表示あり'] : []),
      ],
      open: () => this.load(() => this.messages(inbox, chat)),
    })
    const items = rows.map(entry)
    if (rows.length && this.voice) {
      items[0]!.lines[5] = 'タップ 本文取得　上 音声検索'
      items.unshift({
        search: true,
        lines: [
          'このページの音声検索',
          'グラスのマイクで最大20秒',
          this.settings.localSpeech ? '端末内で認識' : '音声認識先に送信・料金に注意',
          'タップで録音開始',
        ],
        open: () => this.load(() => this.search(rows, entry, !!next || excluded)),
      })
    }
    if (next)
      items.push({
        lines: [...this.identity(account), ...(excluded ? ['未表示あり'] : []), '次の一覧を取得'],
        open: () => this.load(() => this.chats(account, next), true),
      })
    if (!items.length && excluded) return this.incomplete()
    return items
  }
  push(frame: PcmFrame) {
    this.recording?.push(frame)
  }
  micFailed() {
    this.recording?.cancel()
  }
  private async search(rows: Chat[], entry: (c: Chat) => Item, incomplete: boolean): Promise<Item[]> {
    this.view.at = 1
    const voice = this.voice
    const record = recognition(this.settings)
    if (!(await this.verify())) {
      this.close()
      return []
    }
    if (!voice || !record || speechIssues(record).length || !voice.available())
      return [{ lines: ['音声認識の設定とマイクを確認'] }]
    let closed = Promise.resolve(true)
    const job = new Dictation(this.settings, () => {
      closed = voice.stop().catch(() => false)
      this.flow.send({ type: 'release' })
    })
    this.recording = job
    this.flow.send({ type: 'prepare' })
    const result = await job.result
    this.recording = undefined
    const ok = await closed
    if (!ok) {
      this.close()
      return []
    }
    if ('error' in result) return [{ lines: ['音声入力に失敗しました', 'マイクと音声認識設定を確認'] }]
    const term = spokenFilter(result.text)
    if (!term.trim() || agentLabel(term, this.settings) !== term || fitLine(term, width) !== term)
      return [{ lines: ['短い検索語で話し直してください'] }]
    const matches = filterChats(rows, term)
    const back = this.view
    return [
      {
        lines: [
          'このページの検索結果',
          term,
          String(matches.length) + '件',
          ...(incomplete ? ['未表示あり'] : []),
          matches.length ? 'タップで絞り込み' : '2回で戻る',
        ],
        ...(matches.length && {
          open: () => {
            this.view = { at: 0, items: matches.map(entry), back }
            this.draw()
          },
        }),
      },
    ]
  }
  private incomplete(): Item[] {
    return [{ lines: ['表示できる項目がありません', '未表示あり'] }]
  }
  private async messages(inbox: Inbox, chat: Chat): Promise<Item[]> {
    const result = await listCheslyMessages({ ...this.source, mode: null, inbox }, chat)
    if ('error' in result) fail(result.error)
    const { rows, more, excluded } = result.data
    if (!rows.length && (more || excluded)) return this.incomplete()
    return rows.map((m) => ({
      lines: [
        this.label(chat.name),
        m.sender.is_me ? '自分' : '相手 ' + this.label(m.sender.name),
        m.at ? fmtDateTime(Date.parse(m.at)) : '日時不明',
        (m.edited ? '編集済み ' : '') + (m.truncated ? '一部省略' : '本文'),
        ...(more || excluded ? ['未表示あり'] : []),
      ],
      open: () => {
        const pages = readerPages(printableAnswer(m.text, this.settings, true) || R.omitted)
        this.view = { back: this.view, at: 0, pages: true, items: pages.map((page) => ({ lines: [page] })) }
        this.draw()
      },
    }))
  }
  draw() {
    if (this.job.signal.aborted) return
    const { items, at, pages } = this.view
    const item = items[at]
    if (!item) return
    const marker = pageMarker(at, items.length)
    const state = this.flow.getSnapshot()
    const main =
      state.matches('stopping') || state.matches('cancelling')
        ? '音声入力を終了中'
        : state.matches('opening')
          ? 'マイク準備中　タップで取消'
          : state.matches('recording')
            ? '録音中　タップで停止'
            : this.busy
              ? R.loading
              : pages
                ? item.lines[0]!
                : item.lines.map((s) => fitLine(s, width)).join('\n')
    const footer = fitLine(
      this.busy ? '2回で終了' : marker + ' ' + (item.open ? R.choose : R.back),
      roleInnerWidth(layout, 'footer'),
    )
    this.masked = unsafeTranscript(main + '\n' + footer, this.settings)
    this.show({
      layout,
      text: { main: this.masked ? R.omitted : main, footer },
      images: {},
    })
  }
}
