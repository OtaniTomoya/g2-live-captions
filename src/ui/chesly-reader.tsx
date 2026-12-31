import { liveQuery } from 'dexie'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type Discovery, discoverChesly, listCheslyChats, listCheslyMessages } from '../chesly'
import { queryInbox } from '../chesly-inboxes'
import type { Chat, chatPage, messagePage } from '../chesly-messages'
import type { Settings } from '../config'
import { ThreadAsk } from './chesly-ask'
import { currentInbox } from './chesly-grant'
import { MeetingMatches } from './chesly-match'
import { cancelOffer } from './chesly-offer'
import { evValue, Hint, Page, WarnCard } from './common'
import { EditorVoice } from './dictation'
import { useEnv } from './env'
import { searchKey } from './merged'
import { useExport } from './use-export'

type Account = Extract<Discovery, { accounts: unknown }>['accounts'][number]
type View =
  | { accounts: Account[] }
  | { account: Account; number: number; filter: string; page: ReturnType<typeof chatPage> }
  | { account: Account; chat: Chat; page: Awaited<ReturnType<typeof messagePage>> }
const errors = {
  access: 'キーと読み取り権限を確認してください。',
  plan: 'Chesly の契約を確認してください。',
  unsafe: '安全に表示できない情報があります。',
  rate: '利用制限中です。時間をおいてください。',
  changed: '接続先かチャットが変わりました。開き直してください。',
  cancelled: '取得を中止しました。設定と会話を確認してください。',
  unavailable: '取得できませんでした。接続とデータを確認してください。',
}
export function CheslyReader({ settings }: { settings: Settings }) {
  const [closed, close] = useState(false)
  const { controller } = useEnv()
  const [denied] = useState(() => {
    const row = controller.getState().live
    return (
      row && (row.phase === 'starting' || !row.mode.inboxes || row.mode.inboxes.revision !== settings.chesly?.revision)
    )
  })
  return (
    <Page title="受信箱（Chesly）" back>
      {denied ? (
        <Hint>会話を始める前にモードで受信箱を許可してください。新しい許可は次の会話から適用されます。</Hint>
      ) : closed ? (
        <Hint>表示を終了しました。戻って開き直してください。</Hint>
      ) : (
        <Reader settings={settings} close={() => close(true)} />
      )}
    </Page>
  )
}
function Reader({ settings, close }: { settings: Settings; close: () => void }) {
  const { store, controller, agenda } = useEnv()
  const [matching, match] = useState(false)
  const [live] = useState(() => {
    const row = controller.getState().live
    if (!row) return null
    const { mode, id, persisted, phase } = row
    return { mode, id, persisted, phase }
  })
  const { active, signal, anchor, lock } = useExport(settings, close, () => {})
  const [view, show] = useState<View>()
  const [error, say] = useState('')
  const [busy, wait] = useState(false)
  const running = useRef(false)
  const linked = settings.chesly
  const current = () =>
    active() &&
    !controller.demo &&
    controller.getState().live?.id === live?.id &&
    controller.getState().live?.mode === live?.mode
  const verify = () => store.verifyChesly(settings, live)
  useLayoutEffect(() => {
    if (agenda) cancelOffer(agenda)
    const check = () => {
      if (!current()) lock()
    }
    const stop = controller.subscribe(check)
    const off = store.subscribe(check)
    const timer = window.setTimeout(lock, 300000)
    const watch = liveQuery(() => currentInbox(store.db, settings, live)).subscribe({
      next: (v) => {
        if (!v) lock()
      },
      error: lock,
    })
    check()
    return () => {
      watch.unsubscribe()
      stop()
      off()
      window.clearTimeout(timer)
    }
  }, [signal])
  async function load(account?: Account, chat?: Chat, more?: { cursor: string; number: number; filter: string }) {
    if (!current() || !linked) return lock()
    if (running.current) return
    running.current = true
    match(false)
    wait(true)
    show(undefined)
    say('')
    const base = { settings, current, verify, signal }
    try {
      if (!account) {
        const result = await discoverChesly({ ...base, token: linked.apiKey, expected: linked.owner })
        if (!current()) return lock()
        if ('error' in result) return say(errors[result.error])
        const accounts = result.accounts.filter(
          (a) =>
            a.status === 'connected' &&
            queryInbox.safeParse({ id: a.id, network: a.network }).success &&
            (!live || live.mode.inboxes?.accounts.some((b) => a.id === b.id && a.network === b.network)),
        )
        return show({ accounts })
      }
      const source = { ...base, mode: live?.mode ?? null, inbox: { id: account.id, network: account.network } }
      if (chat) {
        const result = await listCheslyMessages(source, chat)
        if (!current()) return lock()
        if ('error' in result) return say(errors[result.error])
        show({ account, chat, page: result.data })
      } else {
        const result = await listCheslyChats(source, more?.cursor)
        if (!current()) return lock()
        if ('error' in result) return say(errors[result.error])
        show({ account, page: result.data, number: more?.number ?? 1, filter: more?.filter ?? '' })
      }
    } catch {
      if (current()) say(errors.unavailable)
    } finally {
      running.current = false
      wait(false)
    }
  }
  return (
    <div ref={anchor} style={{ overflowWrap: 'anywhere' }}>
      <Hint>
        {live ? '会話開始時に許可した受信箱だけを表示します。' : '会話外では接続中の受信箱から選択できます。'}
        一覧の取得時に Chesly
        で全受信箱の接続を確認します。本文はチャットを開いたときに取得します。閲覧だけではAIに送りません。
      </Hint>
      {error && <WarnCard>{error}</WarnCard>}
      {view && (
        <ion-list inset>
          {'accounts' in view ? (
            <>
              {!view.accounts.length && <Hint>利用できる受信箱がありません。</Hint>}
              {view.accounts.map((a) => (
                <ion-item key={a.id} button onClick={() => void load(a)}>
                  <ion-label class="ion-text-wrap">
                    {a.display_name ?? '名称なし'}
                    <p>
                      {a.network} ・ {a.id}
                    </p>
                  </ion-label>
                </ion-item>
              ))}
            </>
          ) : (
            <>
              <Hint>
                {view.account.display_name ?? '名称なし'} ・ {view.account.network} ・ {view.account.id}
              </Hint>
              {'chat' in view ? (
                <>
                  <Hint>{view.chat.name ?? '名称なし'} ・ 最新25件まで</Hint>
                  <ThreadAsk
                    rows={view.page.rows}
                    chat={view.chat}
                    source={{
                      settings,
                      signal,
                      current,
                      verify,
                      mode: live?.mode ?? null,
                      inbox: { id: view.account.id, network: view.account.network },
                    }}
                  />
                </>
              ) : (
                <>
                  {!live && agenda?.generation && (
                    <>
                      <Hint>
                        この一覧を開いている間だけ、予定の参加者と端末内で表示名を照合できます。予定情報は保存・送信しません。グラスの会議カードにも候補の有無を反映します。
                      </Hint>
                      <ion-button
                        expand="block"
                        fill="outline"
                        onClick={() => {
                          show({ ...view, filter: '' })
                          match(!matching)
                        }}
                      >
                        {matching ? '照合をやめる' : '会議前の照合を有効にする'}
                      </ion-button>
                    </>
                  )}
                  {matching && <Hint>{view.number}ページ目だけを照合します。他のページは対象外です。</Hint>}
                  {matching && agenda ? (
                    <MeetingMatches
                      agenda={agenda}
                      rows={view.page.rows}
                      active={current}
                      close={lock}
                      open={(c) => void load(view.account, c)}
                    />
                  ) : (
                    <ChatList
                      number={view.number}
                      initial={view.filter}
                      next={
                        view.page.next
                          ? (filter) =>
                              void load(view.account, undefined, {
                                cursor: view.page.next!,
                                number: view.number + 1,
                                filter,
                              })
                          : undefined
                      }
                      rows={view.page.rows}
                      current={current}
                      open={(chat) => void load(view.account, chat)}
                    />
                  )}
                </>
              )}
              {!view.page.rows.length && <Hint>表示できる項目がありません。</Hint>}
              {((view.page.more && ('chat' in view || matching)) || view.page.excluded) && (
                <Hint>表示していない項目があります。続きは Chesly で確認してください。</Hint>
              )}
            </>
          )}
        </ion-list>
      )}
      <ion-button expand="block" disabled={busy} onClick={() => void load()}>
        {busy ? '確認中' : view ? '受信箱の一覧を再取得' : '受信箱の一覧を取得'}
      </ion-button>
      <ion-button expand="block" fill="clear" onClick={lock}>
        表示を終了
      </ion-button>
    </div>
  )
}

function ChatList({
  number,
  initial,
  next,
  rows,
  current,
  open,
}: {
  number: number
  initial: string
  next: ((filter: string) => void) | undefined
  rows: Chat[]
  current: () => boolean
  open: (chat: Chat) => void
}) {
  const [query, setQuery] = useState(initial)
  const [held, setHeld] = useState(false)
  const locked = useRef(false)
  const advance = next && (
    <ion-button
      expand="block"
      fill="outline"
      disabled={held}
      onClick={() => {
        if (!locked.current && current()) next(query)
      }}
    >
      次のチャット一覧を取得
    </ion-button>
  )
  const page = (
    <Hint>
      {number}ページ目 ・
      絞り込みはこのページだけに適用されます。更新により重複や抜けが生じる場合があります。最初に戻るには受信箱を再取得してください。
    </Hint>
  )

  const key = (s: string) => searchKey(s).replace(/\s/gu, '')
  const needle = key(query)
  const results = rows.filter((c) => !needle || key(c.name ?? '').includes(needle) || key(c.id).includes(needle))
  const update = (text: string) => {
    if (current()) setQuery(text)
  }
  return (
    <>
      {page}
      <Hint>
        取得済みの最大50件を端末内で絞り込みます。クラウド音声認識では話した名前も認識先に送られます。本文を開く前に相手とIDを確認してください。
      </Hint>
      <ion-item>
        <ion-input
          label="チャット名またはID"
          labelPlacement="stacked"
          value={query}
          disabled={held}
          autocomplete="off"
          autocorrect="off"
          autocapitalize="off"
          spellcheck={false}
          onionInput={(e: Event) => {
            if (!locked.current) update(evValue(e))
          }}
        />
      </ion-item>
      <EditorVoice
        field="chat-filter"
        disabled={false}
        useText={(text) =>
          update(
            text
              .normalize('NFKC')
              .trim()
              .replace(/[。.!?]+$/u, '')
              .trim() || text,
          )
        }
        listening={(v) => {
          locked.current = v
          setHeld(v)
        }}
      />
      {query && (
        <ion-button
          fill="clear"
          disabled={held}
          onClick={() => {
            if (!locked.current) update('')
          }}
        >
          絞り込みを解除
        </ion-button>
      )}
      <Hint>
        {results.length}件 / {rows.length}件 ・{' '}
        {held
          ? '音声を反映するか破棄してください。'
          : results.length
            ? 'チャットを選択'
            : '一致するチャットはありません。'}
      </Hint>
      {results.map((c) => (
        <ion-item
          key={c.id}
          button
          disabled={held}
          onClick={() => {
            if (!locked.current && current()) open(c)
          }}
        >
          <ion-label class="ion-text-wrap">
            {c.name || '名称なし'}
            <p>
              {c.type === 'dm' ? '個人' : 'グループ'} ・ {c.id}
            </p>
          </ion-label>
        </ion-item>
      ))}
      {advance}
    </>
  )
}
