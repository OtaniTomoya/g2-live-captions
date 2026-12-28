import { useRef, useState } from 'preact/hooks'
import { originOf, recognition, speechIssues } from '../config'
import { slideSocketUrl } from '../providers'
import {
  normalizeScript,
  readScript,
  type ScriptSnapshot,
  scriptProblem,
  scriptSections,
  scriptSnapshot,
  writeScript,
} from '../script'
import { AudiencePage } from './audience'
import { evChecked, evValue, Hint, Page, WarnCard } from './common'
import { useController, useData, useEnv } from './env'
import { useTextPicker } from './files'
import { LivePage } from './live'
import { pageGuard } from './merged'
import { useRecords } from './people'
import { ScriptTransfer } from './script-transfer'
import { SlidesPage } from './slides'
import { useWrite } from './tasks'

type Draft = { base: ScriptSnapshot; text: string }
export function PresentationPage() {
  const env = useEnv()
  const { store, overlays, controller, nav } = env
  const { settings } = useData()
  const { presenting, live } = useController()
  const { value, signal, notice } = useRecords(() => scriptSnapshot(store.db), undefined, true)
  const [draft, set] = useState<Draft>()
  const [error, report] = useState('')
  const [reading, read] = useState(false)
  const pending = useRef(false)
  const { busy, run } = useWrite('台本を保存できませんでした。端末の空き容量を確認してください。')
  const [sections, index] = useState<ReturnType<typeof scriptSections>>([])
  const [page, turn] = useState(0)
  const disabled = reading || busy || !value
  const text = draft?.text ?? ''
  const problem = scriptProblem(text)
  const dirty = draft !== undefined && text !== (draft.base.body ?? '')
  const stale = draft && value && (draft.base.revision !== value.revision || draft.base.generation !== value.generation)
  function change(next?: Draft) {
    set(next)
    index([])
    turn(0)
    report('')
  }
  const discard = (cancel = signal) =>
    !dirty ||
    overlays.confirm({
      ...(cancel && { signal: cancel }),
      header: '編集中の台本を置き換えますか',
      message: '保存していない変更は失われます。',
      confirm: '置き換える',
      destructive: true,
    })
  async function apply(body: string, cancel: AbortSignal, active: () => boolean) {
    if (!value || !active() || cancel.aborted) return false
    const current = async () => {
      const latest = await scriptSnapshot(store.db)
      if (!active() || cancel.aborted) return false
      if (stale || latest.generation !== value.generation || latest.revision !== value.revision) {
        report('保存済みの台本が変わりました。もう一度取り込んでください。')
        return false
      }
      return true
    }
    if (!(await current()) || !(await discard(cancel)) || !(await current())) return false
    change({ base: value, text: body })
    return true
  }
  async function pick(file: File) {
    if (!signal || signal.aborted || disabled || !value || pending.current) return
    if (!picker.current) return
    const screen = pageGuard(picker.current, env)
    const cancel = AbortSignal.any([signal, screen.signal])
    pending.current = true
    read(true)
    report('')
    try {
      const body = await readScript(file, cancel)
      const issue = scriptProblem(body)
      if (issue) {
        report(issue)
        return
      }
      await apply(body, cancel, screen.valid)
    } catch {
      report('台本を読み込めません。形式や容量を確認し、パスワードのないファイルを選んでください。')
    } finally {
      if (signal.aborted) report('読み込みを中止しました。ファイルを選び直してください。')
      screen.close()
      pending.current = false
      read(false)
    }
  }
  // Native file pickers may return a selection before the foreground DB snapshot.
  const { control, picker } = useTextPicker(
    'script-input',
    signal,
    reading || busy,
    pick,
    '.txt,.md,.markdown,.docx,.pdf',
  )
  function commit(remove: boolean) {
    return (e: Event) =>
      void run(
        e,
        async (active) => {
          if (!value || disabled || stale || (!remove && problem)) return null
          if (
            value.body &&
            !(await overlays.confirm(
              remove
                ? {
                    header: '保存済みの台本を削除しますか',
                    message: 'この端末の台本と編集中の内容を削除します。元に戻せません。',
                    confirm: '削除',
                    destructive: true,
                  }
                : {
                    header: '台本を上書きしますか',
                    message: '保存済みの台本は新しい内容に置き換わります。',
                    confirm: '上書き',
                    destructive: true,
                  },
            ))
          )
            return null
          return writeScript(store.db, draft?.base ?? value, remove ? null : text, active)
        },
        () => {
          change()
          overlays.toast(remove ? '台本を削除しました' : '台本を保存しました', 'success')
        },
      )
  }
  return (
    <Page title="発表" back>
      {notice}
      <ion-list inset={true}>
        {!controller.demo && slideSocketUrl() && (
          <ion-item button={true} data-testid="slides-open" onClick={() => nav.push(<SlidesPage />)}>
            スライド操作
          </ion-item>
        )}
        <ion-item button={true} data-testid="audience-open" onClick={() => nav.push(<AudiencePage />)}>
          質問受付
        </ion-item>
      </ion-list>
      <ion-list inset={true}>
        <ion-list-header>グラスで読む</ion-list-header>
        {presenting ? (
          <ion-item button={true} data-testid="script-end" onClick={() => controller.closeReader?.()}>
            台本の表示を終了
          </ion-item>
        ) : (
          <ion-item
            button={true}
            data-testid="script-start"
            disabled={disabled || dirty || !!stale || !value?.body}
            onClick={(e: Event) =>
              void run(e, async (active) => {
                if (
                  active() &&
                  !disabled &&
                  !dirty &&
                  !stale &&
                  value?.body &&
                  value.revision &&
                  !controller.openScript?.(value.revision)
                )
                  overlays.toast('グラスを接続し、ほかの操作を終了してください。', 'danger')
                return null
              })
            }
          >
            保存済みの台本を表示
          </ion-item>
        )}
        <ion-item
          button={true}
          data-testid="script-follow"
          disabled={disabled || dirty || !!stale || !value?.body || presenting || !!live}
          onClick={(e: Event) =>
            void run(e, async (active) => {
              if (
                !active() ||
                disabled ||
                dirty ||
                stale ||
                !value?.revision ||
                !value.body ||
                !signal ||
                presenting ||
                live
              )
                return null
              const record = recognition(settings)
              if (!record || speechIssues(record).length) {
                overlays.toast('設定で音声認識の接続先とキーを確認してください。', 'danger')
                return null
              }
              if (
                !(await overlays.confirm({
                  signal,
                  header: '音声に合わせて台本を進めますか',
                  message:
                    (settings.mic === 'phone' ? 'スマホ' : 'グラス') +
                    ('local' in record
                      ? 'のマイクで録音し、端末内で認識します。'
                      : 'のマイクで録音し、音声を ' +
                        originOf(record.endpoint.baseUrl) +
                        ' に送ります。認識料金がかかることがあります。') +
                    (settings.privateMode ? '文字起こしは保存しません。' : '文字起こしを端末の会話履歴に保存します。') +
                    '周囲の方の同意を得てください。',
                  confirm: '録音して開始',
                }))
              )
                return null
              if (!active() || signal.aborted || store.get().settings !== settings) return 'expired'
              try {
                if (!controller.startPresentation) throw new Error()
                await controller.startPresentation(value.revision, signal, active)
                if (active() && controller.getState().live?.presentation) {
                  nav.selectTab('home')
                  nav.popToRoot()
                  nav.push(<LivePage />)
                }
              } catch {
                if (active())
                  overlays.toast(
                    '発表を開始できません。台本、音声認識の設定、グラスの接続とほかの操作を確認してください。',
                    'danger',
                  )
              }
              return null
            })
          }
        >
          録音して音声に合わせて進める
        </ion-item>
        <Hint>
          発話が台本と一致すると次の行に進みます。ほかの方が台本を読むと進む場合があります。位置がずれたらスマホで行を指定できます。
        </Hint>
        {(['scriptHidePaused', 'scriptDoubleExit'] as const).map((field) => (
          <ion-item key={field}>
            <ion-toggle
              data-testid={field}
              checked={settings[field]}
              disabled={disabled}
              onionChange={(e: Event) => {
                const toggle = e.target as HTMLIonToggleElement
                const next = evChecked(e)
                void run(e, async (active) => {
                  if (active() && !disabled)
                    await store.update((s) => {
                      if (!active() || s[field] !== settings[field]) throw new Error()
                      return { ...s, [field]: next }
                    })
                  return null
                }).finally(() => {
                  toggle.checked = store.get().settings[field]
                })
              }}
            >
              {field === 'scriptHidePaused' ? '停止中は本文を隠す' : 'ダブルタップで終了'}
            </ion-toggle>
          </ion-item>
        ))}
      </ion-list>
      <Hint>
        録音せずに表示します。上下にスワイプして前後のページへ移動します。タップで一時停止・再開、長押しで終了します。
        {dirty ? '変更を保存してから表示してください。' : ''}
      </Hint>
      <ScriptTransfer base={value} lifetime={signal} disabled={disabled} run={run} apply={apply} />
      <ion-list inset={true}>
        <ion-list-header>発表用の台本</ion-list-header>
        {value?.body && (
          <ion-item
            button={true}
            disabled={disabled}
            data-testid="script-load"
            onClick={(e: Event) =>
              void run(e, async (active) => {
                if ((await discard()) && active()) change({ base: value, text: value.body ?? '' })
                return null
              })
            }
          >
            <ion-label>最新の台本を読み込む</ion-label>
          </ion-item>
        )}
        <ion-item button={true} disabled={disabled} data-testid="script-pick" onClick={() => picker.current?.click()}>
          {reading ? '読み込み中…' : 'ファイルから取り込む'}
        </ion-item>
        <ion-item>
          <ion-textarea
            label="台本"
            labelPlacement="stacked"
            placeholder="ここに入力、または貼り付け"
            data-testid="script-body"
            rows={10}
            disabled={disabled}
            value={text}
            onionInput={(e: Event) => {
              if (!disabled && value) change({ base: draft?.base ?? value, text: normalizeScript(evValue(e)) })
            }}
          />
        </ion-item>
      </ion-list>
      {control}
      <Hint>
        {text.length > 120000 ? '6万文字を超えています' : Array.from(text).length + ' / 60,000文字'}　
        {dirty ? '未保存です。画面を閉じると変更が失われます。' : ''}
      </Hint>
      {error && <WarnCard>{error}</WarnCard>}
      {problem && text && <WarnCard>{problem}</WarnCard>}
      {stale && (
        <WarnCard
          action={
            <ion-button
              disabled={disabled}
              onClick={(e: Event) =>
                void run(e, async (active) => {
                  if ((await discard()) && active()) change()
                  return null
                })
              }
            >
              編集をやめる
            </ion-button>
          }
        >
          保存済みの台本が変わりました。必要な内容をコピーしてから編集をやめてください。
        </WarnCard>
      )}
      <div class="ion-padding-horizontal">
        <ion-button
          expand="block"
          data-testid="script-save"
          disabled={disabled || !!stale || !!problem || !dirty}
          onClick={commit(false)}
        >
          台本を保存
        </ion-button>
        <ion-button
          expand="block"
          fill="outline"
          disabled={disabled || !!problem}
          data-testid="script-sections"
          onClick={() => {
            try {
              const list = scriptSections(text)
              index(list)
              turn(0)
              report(list.length ? '' : '見出しがありません。行頭に「# 」を付けてください。')
            } catch {
              report('見出しを読み取れませんでした。')
            }
          }}
        >
          見出しから読む
        </ion-button>
      </div>
      {sections[page] && (
        <ion-list inset={true}>
          <ion-item>
            <ion-button disabled={!page} onClick={() => turn(page - 1)}>
              前へ
            </ion-button>
            <ion-label class="ion-text-center">
              {page + 1} / {sections.length}
            </ion-label>
            <ion-button data-testid="script-next" disabled={page + 1 >= sections.length} onClick={() => turn(page + 1)}>
              次へ
            </ion-button>
          </ion-item>
          <ion-item>
            <div data-testid="script-section" class="cue-text" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
              {text.slice(sections[page].offset, sections[page + 1]?.offset)}
            </div>
          </ion-item>
        </ion-list>
      )}
      <Hint>
        最新の1件だけを端末に保存します。外部には送りません。UTF-8のテキスト・Markdownは1
        MiB、Word（.docx）・文字のあるPDF（300ページ以内）は16
        MiBまでです。取り込んだ文章の順序や抜けを確認してから保存してください。
      </Hint>
      {value?.body && (
        <ion-list inset={true}>
          <ion-item
            button={true}
            color="danger"
            data-testid="script-delete"
            disabled={disabled || !!stale}
            onClick={commit(true)}
          >
            保存済みの台本を削除
          </ion-item>
        </ion-list>
      )}
    </Page>
  )
}
