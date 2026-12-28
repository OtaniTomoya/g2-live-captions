import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { documentCredential, type Settings } from '../config'
import { hasVisibleText } from '../file-text'
import { copyDirectory, type DirectoryPlan, type FolderHandle, folderPicker, scanDirectory } from '../vault-directory'
import { Hint } from './common'
import { useEnv } from './env'
import { useExport } from './use-export'

export function FolderPanel({ settings, say }: { settings: Settings; say: (message: string) => void }) {
  const { store, nav, stackTab, controller } = useEnv()
  const [busy, set] = useState(false)

  const [selection, select] = useState<{ dir: FolderHandle; settings: Settings }>()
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
  async function choose() {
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
        select({ dir: folder, settings })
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
      ) : dir ? (
        <Review dir={dir} settings={settings} close={() => select(undefined)} report={say} />
      ) : (
        <>
          <Hint>
            選んだフォルダにある保管庫用のファイルを確認し、新しいノートだけをコピーできます。読み書きの許可が必要です。
          </Hint>
          <ion-button disabled={busy} fill="outline" onClick={() => void choose()}>
            コピー先フォルダを選ぶ
          </ion-button>
        </>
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
  const safe =
    hasVisibleText(name) &&
    name.length <= 120 &&
    !/[\p{Bidi_Control}\p{Cc}\p{Cf}]/u.test(name) &&
    !documentCredential(name, settings)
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
            最初は空の専用フォルダをおすすめします。暗号化せずに保存します。共有や自動同期の設定を確認し、コピー中は別のアプリで編集しないでください。保管庫のノートを削除してもコピーは残ります。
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
