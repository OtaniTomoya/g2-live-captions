import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { documentCredential, type Settings } from '../config'
import { hasVisibleText } from '../file-text'
import { connectFolder, disconnectFolder, type FolderGrant } from '../folder-grants'
import { ambiguousFolderMode, type Mode } from '../modes'
import { vaultGrant } from '../vault'
import { copyDirectory, type DirectoryPlan, type FolderHandle, folderPicker, scanDirectory } from '../vault-directory'
import { Hint } from './common'
import { useData, useEnv } from './env'
import { useRecords } from './people'
import { useExport } from './use-export'

type Target = { mode: Mode; previous: string | undefined }
export function visible(name: string, settings: Settings) {
  return (
    hasVisibleText(name) &&
    name.length <= 120 &&
    !/[\p{Bidi_Control}\p{Cc}\p{Cf}]/u.test(name) &&
    !documentCredential(name, settings)
  )
}
export function FolderPanel({ settings, say }: { settings: Settings; say: (message: string) => void }) {
  const { store, nav, stackTab, controller } = useEnv()
  const { modes } = useData()
  const eligible = modes.filter((mode) => vaultGrant(mode, settings))
  const [busy, set] = useState(false)

  const [selection, select] = useState<{ dir: FolderHandle; settings: Settings; target: Target | undefined }>()
  const dir = selection?.settings === settings ? selection.dir : undefined
  const picker = folderPicker()
  const marker = useRef<HTMLDivElement>(null)
  const ticket = useRef(0)
  useLayoutEffect(() => {
    select(undefined)
    set(false)
    const page = marker.current?.closest('.ion-page')
    const cancel = () => {
      ticket.current++
      select(undefined)
      set(false)
    }
    const off = nav.subscribe(cancel)
    page?.addEventListener('ionViewWillLeave', cancel)
    window.addEventListener('pagehide', cancel)
    return () => {
      ticket.current++
      off()
      page?.removeEventListener('ionViewWillLeave', cancel)
      window.removeEventListener('pagehide', cancel)
    }
  }, [settings, nav])
  async function choose(target?: Target) {
    if (
      !picker ||
      busy ||
      dir ||
      settings.privateMode ||
      store.get().settings !== settings ||
      !store.active() ||
      document.hidden
    )
      return
    const id = ++ticket.current
    set(true)
    say('')
    try {
      const host = controller.playbackSignal
      const folder = await picker()
      if (
        id === ticket.current &&
        !host?.aborted &&
        store.get().settings === settings &&
        nav.current() === stackTab &&
        store.active() &&
        !document.hidden
      )
        select({ dir: folder, settings, target })
      else if (id === ticket.current) say('フォルダを選び直してください。')
    } catch (e) {
      if (id === ticket.current)
        say(
          e instanceof DOMException && e.name === 'AbortError'
            ? '選択を中止しました。'
            : 'フォルダを選べません。ZIPを使ってください。',
        )
    } finally {
      if (id === ticket.current) set(false)
    }
  }
  return (
    <div ref={marker}>
      {!picker ? (
        <Hint>この環境ではフォルダに直接保存できません。保管庫を開き、ZIPを作成してください。</Hint>
      ) : dir && selection?.target ? (
        <ConfirmFolder
          dir={dir}
          settings={settings}
          target={selection.target}
          close={() => select(undefined)}
          report={say}
        />
      ) : dir ? (
        <Review dir={dir} settings={settings} close={() => select(undefined)} report={say} />
      ) : (
        <>
          <Hint>
            手動コピーは全モードのノートと取り込んだノートのうち、保存先にないものをまとめてコピーします。読み書きの許可が必要です。
          </Hint>
          <ion-button disabled={busy} fill="outline" onClick={() => void choose()}>
            コピー先フォルダを選ぶ
          </ion-button>
        </>
      )}
      {!controller.demo && !dir && (
        <AutoFolders
          settings={settings}
          modes={eligible}
          busy={busy}
          choose={picker ? choose : undefined}
          report={say}
        />
      )}
    </div>
  )
}
const partial =
  'コピーが中断された可能性があります。空のファイルや一部のノートが残っていないか、保存先を確認してください。'
function Review({
  dir,
  settings,
  close,
  report,
}: {
  dir: FolderHandle
  settings: Settings
  close: () => void
  report: (message: string) => void
}) {
  const { store } = useEnv()
  const [plan, show] = useState<DirectoryPlan>()
  const [saving, wait] = useState(false)
  const name = dir.name
  const safe = visible(name, settings)
  const writing = useRef(false)
  const summary = useRef('')
  function progress(written: number, skipped: number) {
    summary.current =
      '保存確認済み ' +
      written +
      '件、同名のため見送り ' +
      skipped +
      '件、未確認 ' +
      ((plan?.create.length ?? 0) - written - skipped) +
      '件。'
  }
  const { anchor, active, lock } = useExport(
    settings,
    () => {
      if (writing.current) report(summary.current + partial)
      close()
    },
    () => {},
  )
  useLayoutEffect(
    () => () => {
      if (writing.current) report(summary.current + partial)
    },
    [],
  )
  const owner = { settings, active }
  useLayoutEffect(() => {
    if (!safe) return
    void scanDirectory(store.db, dir, owner)
      .then((result) => {
        if (active()) show(result)
      })
      .catch(() => {
        if (active()) {
          report('確認できませんでした。保管庫の内容とフォルダの許可を確認してください。')
          lock()
        }
      })
  }, [dir])
  async function save() {
    if (!plan || !active() || writing.current || saving) return
    wait(true)
    progress(0, 0)
    writing.current = true
    try {
      const { written, skipped } = await copyDirectory(store.db, plan, owner, progress)
      if (active())
        report(
          written + '件をコピーしました。確認後に同名のファイルが見つかったため見送ったものは' + skipped + '件です。',
        )
    } catch {
      if (active()) report(summary.current + partial)
    } finally {
      if (active()) {
        writing.current = false
        lock()
      }
    }
  }
  return (
    <div ref={anchor}>
      {!safe ? (
        <Hint>フォルダ名を安全に表示できません。別の場所を選んでください。</Hint>
      ) : saving ? (
        <Hint>コピー中です。画面を閉じないでください。</Hint>
      ) : plan ? (
        <>
          <Hint>
            コピー先　<bdi style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{name}</bdi>
          </Hint>
          <Hint>
            新規 {plan.create.length}件、同じ内容 {plan.same}件、空のファイル {plan.empty}件、競合 {plan.conflicts}
            件。既存のファイルはそのまま残します。
          </Hint>
          <Hint>
            手動コピーの対象は全モードのノートと取り込んだノートです。最初は空の専用フォルダをおすすめします。暗号化せずに保存します。共有や自動同期の設定を確認し、コピー中は別のアプリで編集しないでください。保管庫のノートを削除してもコピーは残ります。
          </Hint>
          {!!plan.create.length && <ion-button onClick={() => void save()}>新しいノートをコピー</ion-button>}
        </>
      ) : (
        <Hint>同名のファイルを確認中です。</Hint>
      )}
      <ion-button fill="clear" onClick={lock}>
        {saving ? '中止' : '閉じる'}
      </ion-button>
    </div>
  )
}

function AutoFolders({
  settings,
  modes,
  busy,
  choose,
  report,
}: {
  settings: Settings
  modes: Mode[]
  busy: boolean
  choose: ((target: Target) => Promise<void>) | undefined
  report: (message: string) => void
}) {
  const { store } = useEnv()
  const all = useData().modes
  const { value, notice } = useRecords(() => store.db.folderGrants.toArray(), undefined, true)
  async function revoke(grant: FolderGrant) {
    try {
      await disconnectFolder(store.db, grant.mode, grant.consent)
      report('自動コピーを解除しました。コピー済みのファイルと端末側のアクセス許可は残ります。')
    } catch {
      report('解除できませんでした。最新の設定を確認してください。')
    }
  }
  if (!value) return notice
  if (!choose && !value.length) return null
  return (
    <>
      <Hint>フォルダへの自動コピー</Hint>
      {choose && !modes.length && (
        <Hint>モード設定で「保管庫に自動保存」を有効にすると、ここでコピー先を選べます。</Hint>
      )}
      {modes.map((mode) => {
        const grant = value.find((item) => item.mode === mode.id)
        const safe = visible(mode.name, settings)
        const ambiguous = ambiguousFolderMode(mode, all)
        return (
          <ion-list inset={true} key={mode.id}>
            <ion-item>
              <ion-label class="ion-text-wrap">
                {safe ? mode.name : 'モード名を表示できません'}　
                {grant ? '設定済み　許可日時 ' + new Date(grant.grantedAt).toLocaleString('ja-JP') : '未設定'}
              </ion-label>
            </ion-item>
            {ambiguous && (
              <Hint>同名のモードがあるため自動コピーは停止しています。名前を変更してから保存先を選んでください。</Hint>
            )}
            {safe && !ambiguous && choose && (
              <ion-button
                disabled={busy}
                fill="outline"
                onClick={() => void choose({ mode, previous: grant?.consent })}
              >
                {grant ? '保存先を選び直す' : '自動コピー先を選ぶ'}
              </ion-button>
            )}
            {grant && (
              <ion-button fill="clear" onClick={() => void revoke(grant)}>
                自動コピーを解除
              </ion-button>
            )}
          </ion-list>
        )
      })}
      {value
        .filter((g) => !modes.some((m) => m.id === g.mode))
        .map((grant) => (
          <ion-button key={grant.consent} fill="clear" onClick={() => void revoke(grant)}>
            対象外の設定を解除
          </ion-button>
        ))}
    </>
  )
}

function ConfirmFolder({
  dir,
  settings,
  target,
  close,
  report,
}: {
  dir: FolderHandle
  settings: Settings
  target: Target
  close: () => void
  report: (message: string) => void
}) {
  const { store, controller } = useEnv()
  const { anchor, active, lock } = useExport(settings, close, () => {})
  const [busy, set] = useState(false)
  const safe = visible(dir.name, settings) && visible(target.mode.name, settings)
  async function approve() {
    if (!active() || busy || !safe || controller.demo) return
    set(true)
    try {
      await connectFolder(store.db, target.mode, target.previous, dir, { settings, active })
      if (active()) report('次に始める会話から自動コピーします。')
    } catch {
      if (active()) report('設定できませんでした。権限や端末の対応状況、最新のモード設定を確認してください。')
    } finally {
      if (active()) lock()
    }
  }
  return (
    <div ref={anchor}>
      {!safe ? (
        <Hint>モード名または保存先を安全に表示できません。</Hint>
      ) : (
        <>
          <Hint>
            対象モード　<bdi style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{target.mode.name}</bdi>
          </Hint>
          <Hint>
            コピー先　<bdi style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{dir.name}</bdi>
          </Hint>
          <Hint>
            この端末にフォルダへのアクセス情報を保存します。次に始める会話から、通常終了時にマイクの発言を確認なしで暗号化せずコピーします。参加者の同意を得て、共有・同期の設定を確認してください。
          </Hint>
          <Hint>
            空の専用フォルダを選び、コピー中の編集は避けてください。モードを保存すると解除されます。解除やアプリ内の削除後も外部のファイルと端末側の許可は残ります。権限が切れた場合は保存先を選び直してください。
          </Hint>
          <ion-button disabled={busy} onClick={() => void approve()}>
            自動コピーを許可する
          </ion-button>
        </>
      )}
      <ion-button disabled={busy} fill="clear" onClick={lock}>
        キャンセル
      </ion-button>
    </div>
  )
}
