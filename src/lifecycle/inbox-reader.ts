import { liveQuery } from 'dexie'
import { type Discovery, discoverChesly, listCheslyChats, listCheslyMessages } from '../chesly'
import { queryInbox } from '../chesly-inboxes'
import type { Chat, Inbox } from '../chesly-messages'
import type { Settings } from '../config'
import type { Frame } from '../glasses/frame'
import type { Gesture } from '../glasses/input'
import { pagedLayout, roleInnerWidth } from '../glasses/layout'
import { readerPages } from '../glasses/reader-text'
import { READER as R } from '../glasses/strings'
import { fitLine, pageMarker, unsafeTranscript } from '../glasses/text'
import { fmtDateTime } from '../ui/format'
import { agentLabel, printableAnswer } from './agent-reader'
import type { LifecycleDeps } from './controller'

const layout = pagedLayout('reader')
const width = roleInnerWidth(layout, 'main')
type Item = { lines: string[]; open?: () => void }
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
  private busy = false
  constructor(
    private deps: Deps,
    private show: (frame: Frame) => void,
    private exit: () => void,
  ) {
    this.settings = deps.getSettings()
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
    if (this.busy) return
    if (g.kind === 'click') return this.view.items[this.view.at]?.open?.()
    const next = this.view.at + (g.kind === 'scrollDown' ? 1 : -1)
    if (this.view.items[next]) {
      this.view.at = next
      this.draw()
    }
  }
  private async load(read: () => Promise<Item[]>, replace = false) {
    if (this.busy || !this.current()) return
    this.busy = true
    this.draw()
    try {
      const items = await read()
      if (!(await this.verify())) return this.close()
      const back = replace ? this.view.back : this.view
      this.view = {
        at: 0,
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
      this.busy = false
      this.draw()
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
    const items: Item[] = rows.map((chat) => ({
      lines: [
        ...this.identity(account),
        (chat.type === 'dm' ? '個人' : 'グループ') + ' ' + this.label(chat.id.slice(-8)),
        this.label(chat.name),
        'タップで本文を取得',
        ...(excluded || next ? ['未表示あり'] : []),
      ],
      open: () => this.load(() => this.messages(inbox, chat)),
    }))
    if (next)
      items.push({
        lines: [...this.identity(account), ...(excluded ? ['未表示あり'] : []), '次の一覧を取得'],
        open: () => this.load(() => this.chats(account, next), true),
      })
    if (!items.length && excluded) return this.incomplete()
    return items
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
    const main = this.busy ? R.loading : pages ? item.lines[0]! : item.lines.map((s) => fitLine(s, width)).join('\n')
    const footer = fitLine(
      this.busy ? '2回で終了' : marker + ' ' + (item.open ? R.choose : R.back),
      roleInnerWidth(layout, 'footer'),
    )
    this.show({
      layout,
      text: { main: unsafeTranscript(main + '\n' + footer, this.settings) ? R.omitted : main, footer },
      images: {},
    })
  }
}
