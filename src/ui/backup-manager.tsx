import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { applyPortablePreferences } from '../backup-appearance'
import { newBackupSecret } from '../backup-cipher'
import { BackupFailure, backupService, privateBackupRemoval } from '../backup-client'
import { backupCredentialSchema, backupGenerations, backupRecoverySchema } from '../backup-protocol'
import { readSnapshot, SnapshotError } from '../backup-snapshot'
import { uploadSnapshot } from '../backup-upload'
import { toolLabels } from '../glasses/strings'
import { backupOrigin } from '../providers'
import { readPolicy } from '../retention'
import { evValue, Hint } from './common'
import { useController, useData, useEnv } from './env'

type Client = ReturnType<typeof backupService>
type Selection = { cancel: AbortController; client: Client; list: Awaited<ReturnType<Client['list']>> }
function translating(api: ReturnType<typeof useEnv>['translate']) {
  const state = api?.getTranslateState()
  return !!(state?.running || state?.busy || state?.closeError)
}
export function BackupManager() {
  const origin = backupOrigin()
  const { settings } = useData()
  const { live } = useController()
  const [open, set] = useState<boolean | undefined>()
  const { translate } = useEnv()
  const [blocked, block] = useState(() => translating(translate))
  useLayoutEffect(() => {
    if (!origin || !translate) return
    const check = () => {
      const busy = translating(translate)
      if (busy) set(undefined)
      block(busy)
    }
    const off = translate.subscribe(check)
    check()
    return off
  }, [origin, translate])
  if (!origin) return null
  return (
    <ion-list inset={true}>
      <ion-list-header>会話のバックアップ</ion-list-header>
      <Hint>
        保存先は <span style={{ overflowWrap: 'anywhere' }}>{origin}</span>{' '}
        です。自動保存はしません。保存先には受付日時、容量と識別番号が伝わります。保存期間は最長730日です。
      </Hint>
      <Hint>
        端末のデータを消してもバックアップは残ります。ここでバックアップを削除しても、端末の会話と別に保管した録音は残ります。
      </Hint>
      {live || blocked ? (
        <Hint>会話や翻訳を終了してから開いてください。</Hint>
      ) : open === settings.privateMode ? (
        <Access key={origin} origin={origin} close={() => set(undefined)} />
      ) : settings.privateMode ? (
        <>
          <Hint>
            プライベートモード中です。保存先の削除は未確認です。認証してバックアップの全件削除を完了してください。
          </Hint>
          <ion-button fill="outline" color="danger" onClick={() => set(true)}>
            保存先の削除手続き
          </ion-button>
        </>
      ) : (
        <ion-button onClick={() => set(false)}>バックアップを管理</ion-button>
      )}
    </ion-list>
  )
}
function failure(e: unknown) {
  if (e instanceof BackupFailure) {
    switch (e.reason) {
      case 'access':
        return '認証キーと保存先を確認してください。'
      case 'busy':
        return 'しばらく待ってから、もう一度お試しください。'
      case 'changed':
        return '一覧が変わりました。もう一度読み込んでください。'
      case 'unknown':
        return '削除の結果が分かりません。一覧を読み込んで確認してください。'
      case 'invalid':
        return '一覧の内容を確認できませんでした。'
    }
  }
  return '通信を確認し、もう一度一覧を読み込んでください。'
}
function Access({ origin, close }: { origin: string; close: () => void }) {
  const { nav, controller, store, overlays, translate } = useEnv()
  const [settings] = useState(() => store.get().settings)
  const [life] = useState(() => new AbortController())
  const { signal } = life
  const anchor = useRef<HTMLElement>(null)
  const generation = useRef<ReturnType<typeof crypto.randomUUID> | undefined>(undefined)
  const credential = useRef<HTMLIonInputElement>(null)
  function forget() {
    auth.current = ''
    if (credential.current) credential.current.value = ''
  }
  const recovery = useRef('')
  const [step, setStep] = useState<'ready' | 'save' | 'repeat'>('ready')
  const repeated = useRef('')
  const restoreSecret = useRef('')
  const auth = useRef('')
  const running = useRef(false)
  const selected = useRef<Selection | undefined>(undefined)
  const [selection, show] = useState<Selection>()
  const [message, report] = useState('')
  const [busy, wait] = useState(false)
  const active = () =>
    !signal.aborted &&
    !document.hidden &&
    store.active() &&
    store.get().settings === settings &&
    !controller.getState().live &&
    !translating(translate) &&
    nav.current() === 'settings' &&
    origin === backupOrigin() &&
    !controller.playbackSignal?.aborted
  function select(next?: Selection) {
    restoreSecret.current = ''
    recovery.current = ''
    repeated.current = ''
    setStep('ready')
    selected.current = next
    show(next)
  }
  function clear() {
    restoreSecret.current = ''
    life.abort()
    recovery.current = ''
    repeated.current = ''
    forget()
    selected.current = undefined
  }
  function lock() {
    clear()
    close()
  }
  useLayoutEffect(() => {
    const check = () => {
      if (!active()) lock()
    }
    const off = [nav.subscribe(lock), store.subscribe(check), controller.subscribe(check)]
    if (translate) off.push(translate.subscribe(check))
    const page = anchor.current?.closest('.ion-page')
    const host = controller.playbackSignal
    page?.addEventListener('ionViewWillLeave', lock)
    host?.addEventListener('abort', lock)
    window.addEventListener('pagehide', lock)
    document.addEventListener('visibilitychange', check)
    check()
    return () => {
      clear()
      for (const stop of off) stop()
      page?.removeEventListener('ionViewWillLeave', lock)
      host?.removeEventListener('abort', lock)
      window.removeEventListener('pagehide', lock)
      document.removeEventListener('visibilitychange', check)
    }
  }, [life, controller, nav, store, translate])
  function generate() {
    if (!active() || running.current || !selected.current || step !== 'ready') return
    report('')
    try {
      restoreSecret.current = ''
      generation.current = crypto.randomUUID()
      recovery.current = newBackupSecret()
      setStep('save')
    } catch {
      report('復旧キーを作成できませんでした。')
    }
  }
  async function save(target: Selection) {
    if (!active() || running.current || target !== selected.current || step !== 'repeat') return
    const issued = generation.current
    if (!issued) return
    if (!recovery.current || recovery.current !== repeated.current)
      return report('復旧キーが一致しません。控えを確認してください。')
    running.current = true
    wait(true)
    report('')
    const secret = recovery.current
    select()
    const cancel = () => target.cancel.abort()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const id = await uploadSnapshot(
        store.db,
        settings,
        active,
        { ...target, revision: target.list.revision, id: issued },
        secret,
        ({ counts, removedDefaults, size }, signal) =>
          overlays.confirm({
            signal,
            header: '暗号化して保存しますか',
            message:
              `会話${counts.sessions}件（参加者情報・しおりを含む）、発言${counts.segments}件、AIの提案・回答${counts.cues}件（質問原文・コードを含む）、議事録${counts.minutes}件、要約${counts.recaps}件、フォルダ${counts.folders}件、タスク${counts.tasks}件、記憶${counts.cards}件、ノート${counts.notes}件、モード${counts.modes}件、独自テンプレート${counts.custom}件と既定の指定${counts.defaults}件、表示設定を含みます。録音、予定、認証情報は含みません。` +
              (removedDefaults ? '引き継げないテンプレートの指定は' + removedDefaults + '件です。' : '') +
              '送信量は' +
              size.toLocaleString('ja-JP') +
              'バイトです。保存後に端末から消した内容も保存先には残ります。',
            confirm: '保存する',
          }),
      )
      if (active()) report(id ? '保存しました。識別番号 ' + id : '保存を取りやめました。')
    } catch (e) {
      if (!active()) return
      if (e instanceof BackupFailure && e.reason === 'unknown')
        report('保存の結果が分かりません。一覧で識別番号を確認してください。 ' + (e.generation ?? ''))
      else if (target.cancel.signal.aborted) report('端末のデータが変わったため中断しました。一覧を確認してください。')
      else if (e instanceof SnapshotError)
        report(
          e.reason === 'capacity'
            ? '保存できる容量を超えています。'
            : '端末のデータを確認できませんでした。未終了の会話や削除待ちがないか確認してください。',
        )
      else if (e instanceof BackupFailure && e.reason === 'full')
        report('保存先に空きがありません。一覧を確認してください。')
      else report(failure(e))
    } finally {
      signal.removeEventListener('abort', cancel)
      running.current = false
      if (active()) wait(false)
    }
  }
  async function restore(target: Selection, id: string) {
    if (!active() || running.current || target !== selected.current || settings.privateMode) return
    const secret = restoreSecret.current
    if (!backupRecoverySchema.safeParse(secret).success)
      return report('このバックアップを作ったときの復旧キーを入力してください。')
    const release = controller.holdStarts?.('restore')
    if (!release) return report('会話や翻訳、自動要約などの処理が終わってから復元してください。')
    running.current = true
    wait(true)
    report('')
    select()
    let bytes: Uint8Array | undefined
    const cancel = () => {
      bytes?.fill(0)
      release()
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const opened = await target.client.read(target.list.revision, id, secret)
      bytes = opened.bytes
      if (!active()) return
      const { counts, createdAt } = opened
      const policy = await readPolicy(store.db)
      if (!active()) return
      const preview = readSnapshot(bytes, settings)
      const days = policy?.days ?? 0
      const cutoff = Date.now() - days * 86400000
      const protectedIds = new Set(preview.personal.tasks.filter((t) => t.status === 'open').map((t) => t.sessionId))
      const expired = days
        ? preview.conversations.filter(
            ({ info }) => !protectedIds.has(info.id) && info.startedAt <= cutoff && info.endedAt <= cutoff,
          ).length
        : 0
      const retention = days
        ? 'この端末の保存期間は' + days + '日です。現時点で' + expired + '件が削除候補です。'
        : 'この端末の保存期間は無期限です。'
      const date = new Date(createdAt).toLocaleString('ja-JP')
      const ai = await overlays.confirm({
        signal,
        header: '現在のAI設定での利用を許可しますか',
        message:
          '識別番号 ' +
          id +
          '。復元後に要約や質問などの機能を使うと、この端末で設定したAIに復元した内容が送られる場合があります。復元そのものではAIに送信しません。許可しない場合は復元を中止します。',
        confirm: '許可して内容を確認',
      })
      if (!ai || !active()) {
        if (active()) report('復元を取りやめました。')
        return
      }
      const ok = await overlays.confirm({
        signal,
        header: '空の端末に復元しますか',
        message:
          '識別番号 ' +
          id +
          '。作成日時 ' +
          date +
          '。古いバックアップが表示される場合があります。会話' +
          counts.sessions +
          '件、発言' +
          counts.segments +
          '件、タスク' +
          counts.tasks +
          '件、ノート' +
          counts.notes +
          '件、記憶' +
          counts.cards +
          '件、モード' +
          counts.modes +
          '件などを復元します。' +
          retention +
          '既存の会話やモードの変更があれば復元しません。録音、認証キー、共有の許可は復元しません。',
        confirm: '復元する',
      })
      if (!ok || !active()) {
        if (active()) report('復元を取りやめました。')
        return
      }
      signal.removeEventListener('abort', cancel)
      const refreshed = await store.restoreBackup(
        bytes,
        settings,
        active,
        signal,
        () => (active() && ai ? settings : undefined),
        policy,
      )
      if (active())
        report(
          refreshed
            ? '会話' + counts.sessions + '件を含むバックアップを復元しました。表示設定は変更していません。'
            : '復元は完了しました。一覧を更新できないため、アプリを開き直してください。',
        )
      if (!refreshed || !active()) return
      bytes.fill(0)
      const { portable } = preview.preferences
      const label = { light: 'ライト', dark: 'ダーク', auto: '端末に合わせる' }[portable.appearance]
      const { display, hub } = portable
      const toggle = (value: boolean) => (value ? 'オン' : 'オフ')
      const widths = { narrow: '狭い', medium: '標準', wide: '広い' }
      const style = { modes: 'モード選択', text: '文字と時計', cards: 'カードと時計', plain: '一覧のみ' }[hub.style]
      const apply = await overlays
        .confirm({
          signal,
          header: '表示設定も適用しますか',
          message: [
            'データの復元は完了しました。取り消すと今の設定が残ります',
            '外観：' + label,
            '文字起こしの表示：' + toggle(display.transcriptStrip),
            '自分の発言を隠す：' + toggle(display.hideOwnWords),
            '字幕の幅：' + widths[display.captionWidth],
            'ヒントの幅：' + widths[display.cueWidth],
            'ヒントの表示時間：' + display.cueHoldSec + '秒',
            '無音時の消去：' + (display.clearAfterQuietSec ? display.clearAfterQuietSec + '秒後' : 'オフ'),
            '控えめ表示：' + toggle(display.quietCues),
            '待機画面：' + style,
            '一覧で30秒後に消灯：' + toggle(hub.blank),
            (hub.hour12 ? '12' : '24') + '時間表示',
            hub.dayFirst ? '日・月の順' : '月・日の順',
            'ツール：' + hub.tools.map((id) => toolLabels[id]).join('、'),
            '台本の停止中に本文を隠す：' + toggle(portable.scriptHidePaused),
            '台本のダブルタップで終了：' + toggle(portable.scriptDoubleExit),
          ].join('。'),
          confirm: '表示設定を適用',
        })
        .catch(() => false)
      if (!apply || !active()) return
      try {
        await store.update((current) => {
          if (!active() || current !== settings) throw Error()
          return applyPortablePreferences(current, portable)
        })
        if (store.active() && !document.hidden && nav.current() === 'settings')
          overlays.toast('データを復元し、表示設定を適用しました。', 'success')
      } catch {
        if (active())
          report('データは復元済みです。表示設定を保存できたか確認できません。アプリを開き直して確認してください。')
      }
    } catch (e) {
      if (active())
        report(
          e instanceof BackupFailure && e.reason === 'invalid'
            ? '復旧キーが違うかバックアップを確認できませんでした。'
            : e instanceof BackupFailure
              ? failure(e)
              : e instanceof SnapshotError && e.reason === 'unavailable'
                ? '既存データや保存期間の変更、削除待ちがないか確認してください。復元は行っていません。'
                : '復元できませんでした。空き容量と端末の状態を確認してください。',
        )
    } finally {
      signal.removeEventListener('abort', cancel)
      bytes?.fill(0)
      release()
      running.current = false
      if (active()) wait(false)
    }
  }
  async function run(target?: Selection, id?: string) {
    if (running.current || !active() || (target && target !== selected.current)) return
    if (!backupCredentialSchema.safeParse(auth.current).success)
      return report('保存先の認証キーを確認してください。復旧キーは使えません。')
    running.current = true
    wait(true)
    report('')
    try {
      if (settings.privateMode) {
        const remove = privateBackupRemoval(origin, auth.current, settings, signal, active)
        forget()
        const verified = await remove((count) =>
          overlays.confirm({
            signal,
            header: '保存先の全件削除を実行しますか',
            message:
              origin +
              ' のバックアップ' +
              count +
              '件をすべて削除します。復元できなくなります。0件でも以前の一覧からの保存を無効にします。削除後に件数を再確認します。',
            confirm: '全件削除して確認',
            destructive: true,
          }),
        )
        if (active())
          report(
            verified ? '削除後に0件を確認しました。他の端末から後で保存される場合があります。' : '削除は未確認です。',
          )
        return
      }
      if (!target) {
        select()
        const cancel = new AbortController()
        const client = backupService(origin, auth.current, settings, AbortSignal.any([cancel.signal, signal]), active)
        const list = await client.list()
        if (active()) select({ client, list, cancel })
        return
      }
      const ok = await overlays.confirm({
        signal,
        header: id ? 'このバックアップを削除しますか' : 'すべてのバックアップを削除しますか',
        message:
          (id ? '識別番号 ' + id : '保存先の全件') +
          ' を削除すると、他の端末からも復元できなくなります。元に戻せません。',
        confirm: '削除する',
        destructive: true,
      })
      if (!ok || !active() || target !== selected.current) return
      select()
      if (id) await target.client.remove(target.list.revision, id)
      else await target.client.wipe(target.list.revision)
      if (active()) report('保存先から削除しました。')
    } catch (e) {
      if (active()) {
        select()
        report(
          settings.privateMode ? '削除は未確認です。認証キーと通信を確認し、もう一度手続きしてください。' : failure(e),
        )
      }
    } finally {
      running.current = false
      if (active()) wait(false)
    }
  }
  return (
    <>
      <Hint>認証キーは保存しません。画面を離れるとロックします。</Hint>
      <ion-item ref={anchor}>
        <ion-input
          ref={credential}
          label="バックアップの認証キー"
          labelPlacement="stacked"
          type="password"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          disabled={busy}
          onionInput={(e: Event) => {
            if (!active() || running.current) return
            auth.current = evValue(e).trim()
            select()
            report('')
          }}
        />
      </ion-item>
      <ion-button disabled={busy} onClick={() => void run()}>
        {settings.privateMode ? '件数を調べて削除を確認' : 'バックアップ一覧を読み込む'}
      </ion-button>
      <ion-button fill="clear" onClick={lock}>
        閉じてロック
      </ion-button>
      {settings.privateMode && !message && (
        <Hint>保存先の削除は未確認です。バックアップの保存や復元はできません。</Hint>
      )}
      {busy && <Hint>処理中です。保存や削除の途中で閉じた場合は、次回の一覧で結果を確認してください。</Hint>}
      {message && (
        <div role="status" style={{ overflowWrap: 'anywhere' }}>
          <Hint>{message}</Hint>
        </div>
      )}
      {selection &&
        (selection.list.generations.length >= backupGenerations ? (
          <Hint>保存先がいっぱいです。不要なバックアップを削除してください。</Hint>
        ) : step === 'ready' ? (
          <ion-button disabled={busy} onClick={generate}>
            新しいバックアップを作る
          </ion-button>
        ) : (
          <>
            <Hint>
              復旧キーはこのバックアップ専用です。紛失すると復元できません。送信結果を確認できるよう、識別番号と一緒に安全な場所に控えてください。
            </Hint>
            {step === 'save' ? (
              <>
                <p style={{ overflowWrap: 'anywhere', userSelect: 'text' }}>識別番号 {generation.current}</p>
                <p style={{ overflowWrap: 'anywhere', userSelect: 'text' }}>復旧キー {recovery.current}</p>
                <ion-button
                  onClick={() => {
                    report('')
                    setStep('repeat')
                  }}
                >
                  控えたので隠す
                </ion-button>
              </>
            ) : (
              <>
                <ion-item>
                  <ion-input
                    label="控えた復旧キーを再入力"
                    labelPlacement="stacked"
                    type="password"
                    autocomplete="off"
                    autocapitalize="off"
                    autocorrect="off"
                    spellcheck={false}
                    onionInput={(e: Event) => {
                      if (active() && !running.current) repeated.current = evValue(e).trim()
                    }}
                  />
                </ion-item>
                <ion-button onClick={() => void save(selection)}>保存内容を確認</ion-button>
              </>
            )}
            <ion-button
              fill="clear"
              onClick={() => {
                select(selection)
                report('')
              }}
            >
              作成をやめる
            </ion-button>
          </>
        ))}
      {step === 'ready' &&
        selection &&
        (selection.list.generations.length === 0 ? (
          <Hint>バックアップはありません。</Hint>
        ) : (
          <>
            <ion-item>
              <ion-input
                label="復元用の復旧キー"
                labelPlacement="stacked"
                type="password"
                autocomplete="off"
                autocapitalize="off"
                autocorrect="off"
                spellcheck={false}
                disabled={busy}
                onionInput={(e: Event) => {
                  if (active() && !running.current) restoreSecret.current = evValue(e).trim()
                }}
              />
            </ion-item>
            {selection.list.generations.map((row) => (
              <ion-item key={row.id}>
                <ion-label class="ion-text-wrap">
                  受付 {new Date(row.created).toLocaleString('ja-JP')}
                  <p>
                    期限 {new Date(row.expires).toLocaleString('ja-JP')} ・ {row.size.toLocaleString('ja-JP')} バイト
                  </p>
                  <p style={{ overflowWrap: 'anywhere' }}>識別番号 {row.id}</p>
                  <ion-button disabled={busy} onClick={() => void restore(selection, row.id)}>
                    このバックアップを復元
                  </ion-button>
                  <ion-button disabled={busy} fill="clear" color="danger" onClick={() => void run(selection, row.id)}>
                    このバックアップを削除
                  </ion-button>
                </ion-label>
              </ion-item>
            ))}
            <ion-button disabled={busy} fill="outline" color="danger" onClick={() => void run(selection)}>
              バックアップを全件削除
            </ion-button>
          </>
        ))}
    </>
  )
}
