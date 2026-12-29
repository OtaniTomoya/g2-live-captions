import { useRef, useState } from 'preact/hooks'
import { agentIssue } from '../agent'
import { llmForUse, originOf, redact, validateLlmRecord } from '../config'
import { grantRoute, routeAgent } from '../cues/agent-route'
import { shortInstruction } from '../generate-mode'
import {
  CUE_LABEL,
  CUE_TYPES,
  type CueType,
  MODE_NAME_MAX,
  type Mode,
  ModeSchema,
  newCustomMode,
  QUICK_ACTION_MAX,
  type QuickAction,
  sameModeLabel,
} from '../modes'
import { InboxPanel } from './chesly-picker'
import { evChecked, evValue, Hint, invalid, Page, WarnCard } from './common'
import { useData, useEnv } from './env'
import { ModeFilesPage } from './files'
import { RecapPreferences, useOperation } from './recap'
import {
  ActionsChanged,
  actionsChanged,
  ConsentChanged,
  DeletedMode,
  DuplicateMode,
  ExpiredScreen,
  editedMode,
  type ModeEdits,
} from './store'

/** 設定 > モード (SPEC §7, I-092). Built-ins: 保存しない and automatic name search is editable; 複製 for more. */

const CUE_HELP: Readonly<Record<CueType, string>> = {
  answer: '聞かれたことに答える',
  followUp: '話を深める質問を出す',
  explain: '用語や話の背景を補う',
  named: '話に出た人、企業、場所、用語を一文で説明する',
  factCheck: '明らかな事実の誤りを指摘する',
  share: '話題になりそうな情報を出す',
  advice: '進め方の助言を出す',
  recap: '一定時間ごとに要点をまとめる',
  fallacy: '論理の飛躍を指摘する',
}

const LANGS: readonly { value: string; label: string }[] = [
  { value: 'ja', label: '日本語' },
  { value: 'en', label: '英語' },
  { value: 'zh', label: '中国語' },
  { value: 'ko', label: '韓国語' },
  { value: 'es', label: 'スペイン語' },
  { value: 'fr', label: 'フランス語' },
  { value: 'de', label: 'ドイツ語' },
]

const RECAP: readonly number[] = [0, 5, 10, 15, 20, 30, 60]

const newId = (p: string) => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

const MODE_FAILURE = {
  save: 'モードを保存できませんでした。もう一度お試しください。',
  delete: 'モードを削除できませんでした。もう一度お試しください。',
  reorder: 'モードの並び順を保存できませんでした。もう一度並べ替えてください。',
}

function useModeChange() {
  const { overlays } = useEnv()
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const run = async (operation: keyof typeof MODE_FAILURE, task: () => Promise<void>) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    try {
      await task()
    } catch (e) {
      const message =
        e instanceof ExpiredScreen
          ? ExpiredScreen.text
          : e instanceof DeletedMode
            ? 'このモードは削除されました。'
            : e instanceof DuplicateMode
              ? DuplicateMode.text
              : e instanceof ConsentChanged
                ? 'モードか接続設定が変わりました。画面を開き直して送信の許可を確認してください。'
                : e instanceof ActionsChanged
                  ? 'クイック操作が変更されました。下書きは保存していません。'
                  : MODE_FAILURE[operation]
      overlays.toast(message, 'danger')
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return { busy, run }
}

/** zod issues → field path string ("name", "quickActions.0.label", …) → ja message. */
export function modeIssues(m: Mode): Map<string, string> {
  const out = new Map<string, string>()
  const r = ModeSchema.safeParse(m)
  if (r.success) return out
  for (const i of r.error.issues) {
    const path = i.path.join('.')
    const f = String(i.path.at(-1) ?? '')
    const msg =
      f === 'name'
        ? `名前を1〜${MODE_NAME_MAX}文字で入力してください`
        : f === 'category'
          ? `分類は${MODE_NAME_MAX}文字以内にしてください`
          : f === 'purpose'
            ? '目的は300文字以内にしてください'
            : f === 'label'
              ? 'ラベルを1〜8文字で入力してください'
              : f === 'prompt'
                ? '指示を1〜500文字で入力してください'
                : f === 'quickActions'
                  ? `クイック操作は${QUICK_ACTION_MAX}個までです`
                  : '値を確認してください'
    if (!out.has(path)) out.set(path, msg)
  }
  return out
}

function ModeGenerator() {
  const { settings, pendingAI } = useData()
  const op = useOperation()
  const [open, expand] = useState(false)
  const [description, set] = useState('')
  const provider = llmForUse(settings, 'actions')
  const valid = shortInstruction.safeParse(description).success
  const create = op.env.controller.generateMode
  const problem = !settings.display.showSupport
    ? '設定で会話サポートをオンにしてください。'
    : pendingAI
      ? 'AIの設定を保存しています。'
      : !provider || validateLlmRecord(provider).length || !create
        ? 'クイック操作用のAIとキーを設定してください。'
        : ''
  return (
    <>
      <ion-list inset={true}>
        <ion-item
          button={true}
          disabled={op.busy}
          detail={false}
          data-testid="mode-generate-open"
          onClick={() => expand(!open)}
        >
          <ion-label>説明からモードを作成</ion-label>
          <ion-note slot="end">{open ? '閉じる' : 'AI'}</ion-note>
        </ion-item>
        {open && (
          <>
            <ion-item>
              <ion-textarea
                label="どんな会話で、どんな助けが必要ですか"
                labelPlacement="stacked"
                placeholder="例　英語の商談で価格と納期を確認したい"
                counter={true}
                maxlength={500}
                autoGrow={true}
                disabled={op.busy}
                value={description}
                data-testid="mode-description"
                onionInput={(e: Event) => {
                  set(evValue(e))
                  op.report('')
                }}
              />
            </ion-item>
            {description && !valid && <WarnCard>説明は改行や制御文字を含めず、1〜500文字で入力してください。</WarnCard>}
            {problem ? (
              <WarnCard>{problem}</WarnCard>
            ) : (
              <Hint>
                入力した説明だけをクイック操作用のAI（{provider?.label || '既定のAI'}　{provider?.model}　
                {provider && originOf(provider.endpoint.baseUrl)}
                ）に送ります。作成ごとに1回分を使います。案は確認してから保存できます。
              </Hint>
            )}
            <ion-button
              fill="clear"
              disabled={!!problem || op.busy || !valid}
              data-testid="mode-generate"
              onClick={(e: Event) =>
                void op.run(e, async (signal, active) => {
                  if (!create || problem) return
                  op.report('モード案を作成中です。')
                  const result = await create(description, signal)
                  if (!active()) {
                    op.report('作成を中止しました。')
                    return
                  }
                  op.report(result.message)
                  if (result.draft) {
                    set('')
                    expand(false)
                    op.report('')
                    op.env.nav.push(<ModeEditorPage draft={result.draft} generated={true} />)
                  }
                })
              }
            >
              案を作成（1回）
            </ion-button>
            {op.status}
          </>
        )}
      </ion-list>
    </>
  )
}

export function ModesPage() {
  const env = useEnv()
  const { modes } = useData()
  const drag = useRef<string[] | null>(null)
  const { busy, run } = useModeChange()
  const add = () => {
    const order = Math.max(-1, ...modes.map((m) => m.order)) + 1
    env.nav.push(<ModeEditorPage draft={newCustomMode(newId('mode'), order)} />)
  }
  return (
    <Page
      title="モード"
      back={true}
      end={
        <ion-button onClick={add} data-testid="add-mode">
          追加
        </ion-button>
      }
    >
      <ModeGenerator />
      <ion-list inset={true}>
        <ion-item button={true} data-testid="recap-settings" onClick={() => env.nav.push(<RecapPreferences />)}>
          要約の設定
        </ion-item>
        <ion-reorder-group
          disabled={busy}
          data-testid="mode-reorder"
          onionReorderStart={() => {
            drag.current = modes.map((m) => m.id)
          }}
          onionReorderEnd={(e: Event) => {
            const detail = (e as CustomEvent<{ from: number; to: number; complete: (x?: unknown) => unknown }>).detail
            const before = drag.current ?? modes.map((m) => m.id)
            drag.current = null
            // Revert Ionic's DOM move; Preact re-renders the list in the stored order.
            detail.complete(false)
            if (detail.from === detail.to) return
            const ids = [...before]
            const [moved] = ids.splice(detail.from, 1)
            if (moved === undefined) return
            ids.splice(detail.to, 0, moved)
            void run('reorder', () => env.store.reorderModes(ids, before))
          }}
        >
          {modes.map((m) => (
            <ion-item
              key={m.id}
              button={true}
              detail={false}
              data-mode={m.id}
              onClick={() => env.nav.push(<ModeEditorPage modeId={m.id} />)}
            >
              <ion-label>
                {m.name}
                <p>
                  {m.category || 'その他'}
                  {m.builtin ? '　標準' : ''}
                  {m.noSave ? '　保存しない' : ''}
                </p>
              </ion-label>
              <ion-reorder slot="end" />
            </ion-item>
          ))}
        </ion-reorder-group>
      </ion-list>
      <Hint>
        右端をドラッグして並べ替えます。開始画面では分類ごとにまとまり、上にある分類から順に並びます。スマホでは「字幕のみ」が最後です。グラスでは「字幕のみ」の次に「翻訳」があります。
      </Hint>
    </Page>
  )
}

import { validDestination } from '../hindsight'

export function ModeEditorPage({ modeId, draft, generated }: { modeId?: string; draft?: Mode; generated?: boolean }) {
  const env = useEnv()
  const { modes } = useData()
  const [savedId, setSavedId] = useState(modeId)
  const stored = savedId ? modes.find((m) => m.id === savedId) : undefined
  const base = savedId ? stored : draft
  const [edits, setEdits] = useState<ModeEdits>({})
  const { busy, run } = useModeChange()
  if (!base)
    return (
      <Page title="モード" back={true}>
        <div class="empty">このモードは削除されました。</div>
      </Page>
    )
  const m = editedMode(base, edits)
  const settings = env.store.get().settings
  const connection = settings.hindsight
  const grant = m.hindsight
  const granted = !!connection && grant?.mode === m.id && grant.revision === connection.revision
  const eligible = connection && !settings.privateMode && !m.noSave && validDestination(connection, settings)
  const surfaces = ['cueAgent', 'actionAgent'] as const
  const names = { cueAgent: '会話中のヒント', actionAgent: 'クイック操作' }
  const agents = settings.agents.filter((a) => !agentIssue(a, settings))
  const labelTaken = generated && !stored && modes.some((x) => sameModeLabel(x, m))
  const conflict = actionsChanged(base, edits)
  const ro = m.builtin
  const issues = modeIssues(m)
  const dirty = !stored || JSON.stringify(m) !== JSON.stringify(stored)
  const set = <K extends keyof ModeEdits>(k: K, v: ModeEdits[K]) => setEdits((x) => ({ ...x, [k]: v }))
  const setActions = (after: QuickAction[]) =>
    set('quickActions', { before: edits.quickActions?.before ?? base.quickActions, after })
  const setQa = (i: number, patch: Partial<QuickAction>) =>
    setActions(m.quickActions.map((q, j) => (j === i ? { ...q, ...patch } : q)))

  const save = (e: Event) => {
    const page = (e.currentTarget as HTMLElement).closest('.ion-page')
    void run('save', async () => {
      const grants = surfaces.filter(
        (surface) => edits[surface] && edits[surface]?.consent !== stored?.[surface]?.consent,
      )
      if (grants.length) {
        const targets = grants.map((surface) => {
          const row = routeAgent(settings, m, surface)
          if (!row || env.controller.demo) throw new ExpiredScreen()
          return (
            names[surface] +
            ' → 接続' +
            (settings.agents.indexOf(row) + 1) +
            ' ' +
            row.label +
            ' ' +
            row.endpoint.baseUrl +
            ' ' +
            row.model
          )
        })
        if (
          !(await env.overlays.confirm({
            header: '次の会話から発言を送りますか？',
            message: redact(
              targets.join('、') +
                '。確定した発言とモードの指示を送ります。ヒントは数秒ごとに送る場合があります。接続先で記録、課金、操作が行われる可能性があります。失敗時や12秒で応答がない場合は通常のAIにも送ります。参加者全員の同意を得てください。',
              settings,
            ),
            confirm: '許可して保存',
          }))
        )
          return
        if (settings !== env.store.get().settings || !page?.isConnected) throw new ExpiredScreen()
      }
      const permitVault = edits.vaultAuto && edits.vaultAuto.consent !== stored?.vaultAuto?.consent
      const permitMemory = edits.hindsight && edits.hindsight.consent !== stored?.hindsight?.consent
      if (permitVault || permitMemory) {
        if (
          env.controller.demo ||
          settings.privateMode ||
          m.noSave ||
          (permitMemory && (!eligible || !granted || !connection))
        )
          throw new ConsentChanged()
        const life = new AbortController()
        const cancel = () => life.abort()
        const host = env.controller.playbackSignal
        const off = env.nav.subscribe(cancel)
        page?.addEventListener('ionViewWillLeave', cancel)
        document.addEventListener('visibilitychange', cancel)
        window.addEventListener('pagehide', cancel)
        host?.addEventListener('abort', cancel)
        try {
          if (
            !page?.isConnected ||
            host?.aborted ||
            document.hidden ||
            settings !== env.store.get().settings ||
            stored !== env.store.get().modes.find((x) => x.id === m.id)
          )
            return
          if (
            permitVault &&
            !(await env.overlays.confirm({
              signal: life.signal,
              header: '端末の保管庫に自動保存しますか',
              message:
                '「' +
                redact(m.name, settings) +
                '」で新しく始めた会話の終了時に、他の人を含むマイクの確定発言を確認なしで端末内に保存します。会話の削除や保存期間にかかわらず残ります。不要になったら保管庫から削除してください。参加者全員の同意を得てください。',
              confirm: '自動保存を許可',
            }))
          )
            return
          if (life.signal.aborted) return
          if (
            permitMemory &&
            connection &&
            !(await env.overlays.confirm({
              signal: life.signal,
              header: '会話の終了時に自動送信しますか',
              message:
                '「' +
                redact(m.name, settings) +
                '」で新しく開始する会話が対象です。終了時に他の人を含むマイクの確定発言を確認画面なしで ' +
                connection.origin +
                ' のバンク「' +
                connection.bank +
                '」に送ります。料金がかかる場合があります。端末で消しても外部に残ります。参加者全員の同意を得てください。',
              confirm: '許可して保存',
            }))
          )
            return
          if (
            life.signal.aborted ||
            settings !== env.store.get().settings ||
            stored !== env.store.get().modes.find((x) => x.id === m.id) ||
            !page?.isConnected ||
            document.hidden ||
            env.nav.current() !== env.stackTab
          )
            return
        } finally {
          off()
          page?.removeEventListener('ionViewWillLeave', cancel)
          document.removeEventListener('visibilitychange', cancel)
          window.removeEventListener('pagehide', cancel)
          host?.removeEventListener('abort', cancel)
        }
      }
      await env.store.saveMode(ModeSchema.parse(m), stored ? edits : undefined, generated && !stored)
      setSavedId(m.id)
      setEdits({})
      env.overlays.toast('保存しました', 'success')
      if (!stored) env.nav.pop(page)
    })
  }

  const del = (e: Event) => {
    const page = (e.currentTarget as HTMLElement).closest('.ion-page')
    void run('delete', async () => {
      const ok = await env.overlays.confirm({
        header: 'このモードを削除しますか',
        message: 'このモードに登録した声も削除します。これまでの会話は残ります。',
        confirm: '削除',
        destructive: true,
      })
      if (!ok) return
      const result = await env.store.deleteMode(m.id)
      env.nav.pop(page)
      if (result === 'selectionFailed') {
        env.overlays.toast(
          'モードは削除しました。開始時のモードを保存できませんでした。アプリを開き直してください。',
          'danger',
        )
      } else env.overlays.toast('削除しました')
    })
  }

  const duplicate = () => {
    const order = Math.max(-1, ...modes.map((x) => x.order)) + 1
    const name = `${m.name}のコピー`.slice(0, MODE_NAME_MAX)
    env.nav.push(
      <ModeEditorPage
        draft={{
          ...structuredClone(m),
          id: newId('mode'),
          name,
          builtin: false,
          vaultAuto: undefined,
          hindsight: undefined,
          inboxes: undefined,
          cueAgent: undefined,
          actionAgent: undefined,
          namedLookup: false,
          useReferences: false,
          order,
          quickActions: m.quickActions.map((q) => ({ ...q, id: newId('qa') })),
        }}
      />,
    )
  }

  const err = (path: string) => issues.get(path)

  return (
    <Page
      title={stored ? m.name || 'モード' : '新しいモード'}
      back={true}
      end={
        <ion-button
          strong={true}
          disabled={issues.size > 0 || !dirty || busy || conflict || !!labelTaken}
          onClick={save}
          data-testid="save-mode"
        >
          保存
        </ion-button>
      }
    >
      {labelTaken && <WarnCard>{DuplicateMode.text}</WarnCard>}
      {generated && !stored && (
        <Hint>AIが作成した案です。目的とクイック操作の指示を確認し、必要に応じて編集してから保存してください。</Hint>
      )}
      {ro ? (
        <Hint>
          標準のモードでは「参考資料」「保存しない」と、名前のヒントがある場合は自動検索を変更できます。ほかを変えるときは複製してください。
        </Hint>
      ) : null}
      {stored ? (
        <ion-list inset={true}>
          <ion-item
            button={true}
            disabled={busy}
            data-testid="mode-files"
            onClick={() => env.nav.push(<ModeFilesPage modeId={stored.id} />)}
          >
            参考資料
          </ion-item>
          <ion-item>
            <ion-toggle
              disabled={busy}
              checked={!!m.useReferences}
              data-field="useReferences"
              onionChange={(e: Event) => set('useReferences', evChecked(e))}
            >
              AIで参考資料を使う
            </ion-toggle>
          </ion-item>
          <Hint>
            オンにしてモードを保存すると、次の会話から、選んだ資料名と関連する抜粋をヒント、標準の「回答」、会話中の「質問」のAIに送ります。保存しない会話も対象です。資料の追加・解除はすぐに反映されます。
          </Hint>
        </ion-list>
      ) : (
        <Hint>参考資料はモードを保存してから選べます。複製元の資料は引き継ぎません。</Hint>
      )}
      {conflict && !busy ? (
        <WarnCard
          action={
            <ion-button
              size="small"
              fill="clear"
              data-testid="reload-actions"
              onClick={() => {
                const { quickActions, ...rest } = edits
                setEdits(rest)
              }}
            >
              クイック操作の下書きを破棄
            </ion-button>
          }
        >
          編集中にクイック操作が更新されました。クイック操作の下書きだけを破棄すると、保存済みの内容から編集し直せます。
        </WarnCard>
      ) : null}
      <ion-list inset={true}>
        <ion-item>
          <ion-input
            label="名前"
            labelPlacement="stacked"
            value={m.name}
            maxlength={MODE_NAME_MAX}
            counter={!ro}
            disabled={ro || busy}
            ref={invalid(err('name'))}
            errorText={err('name')}
            data-field="name"
            onionInput={(e: Event) => set('name', evValue(e))}
          />
        </ion-item>
        <ion-item>
          <ion-input
            label="分類"
            labelPlacement="stacked"
            placeholder="例: 仕事"
            value={m.category}
            maxlength={MODE_NAME_MAX}
            disabled={ro || busy}
            ref={invalid(err('category'))}
            errorText={err('category')}
            data-field="category"
            onionInput={(e: Event) => set('category', evValue(e))}
          />
        </ion-item>
        <ion-item>
          <ion-textarea
            label="目的"
            labelPlacement="stacked"
            placeholder="どんな場面で、どんなヒントがほしいか"
            autoGrow={true}
            value={m.purpose}
            maxlength={300}
            disabled={ro || busy}
            ref={invalid(err('purpose'))}
            errorText={err('purpose')}
            data-field="purpose"
            onionInput={(e: Event) => set('purpose', evValue(e))}
          />
        </ion-item>
      </ion-list>
      {!env.controller.demo && (agents.length > 0 || m.cueAgent || m.actionAgent) && (
        <>
          <ion-list inset={true}>
            <ion-list-header>
              <ion-label>AIの送信先</ion-label>
            </ion-list-header>
            {surfaces.map((surface) => (
              <ion-item key={surface}>
                <ion-select
                  label={names[surface]}
                  data-field={surface}
                  labelPlacement="stacked"
                  cancelText="キャンセル"
                  okText="決定"
                  disabled={busy}
                  value={routeAgent(settings, m, surface)?.id ?? (m[surface] ? 'inactive' : 'usual')}
                  onionChange={(e: Event) => {
                    const id = evValue(e)
                    const agent = agents.find((a) => a.id === id)
                    if (id === 'usual') set(surface, undefined)
                    else if (agent && !settings.privateMode) set(surface, grantRoute(agent))
                  }}
                >
                  <ion-select-option value="usual">通常のAI</ion-select-option>
                  {m[surface] && !routeAgent(settings, m, surface) && (
                    <ion-select-option value="inactive" disabled>
                      無効（通常のAI）
                    </ion-select-option>
                  )}
                  {!settings.privateMode &&
                    agents.map((row) => (
                      <ion-select-option key={row.id} value={row.id}>
                        接続{settings.agents.indexOf(row) + 1}　{row.label}
                        {row.id === settings.defaultAgentId ? '（既定）' : ''}
                      </ion-select-option>
                    ))}
                </ion-select>
              </ion-item>
            ))}
          </ion-list>
          <Hint>
            エージェントに発言を送る設定です。保存後、次の会話から使います。プライベート中は通常のAIを使います。接続を編集した場合は選び直してください。
          </Hint>
        </>
      )}
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>出すヒント</ion-label>
        </ion-list-header>
        {CUE_TYPES.map((t) => (
          <ion-item key={t}>
            <ion-toggle
              checked={m.cueTypes[t]}
              disabled={ro || busy}
              data-cue={t}
              onionChange={(e: Event) => {
                const value = evChecked(e)
                set('cueTypes', { ...edits.cueTypes, [t]: value })
                if (t === 'named' && !value) set('namedLookup', false)
              }}
            >
              <ion-label>
                {CUE_LABEL[t]}
                <p>{CUE_HELP[t]}</p>
              </ion-label>
            </ion-toggle>
          </ion-item>
        ))}
        {m.cueTypes.named && (
          <ion-item>
            <ion-toggle
              checked={!!m.namedLookup}
              disabled={busy}
              data-field="namedLookup"
              onionChange={(e: Event) => set('namedLookup', evChecked(e))}
            >
              <ion-label>
                企業名・人名を自動検索
                <p>
                  ウェブ検索もオンのとき、会話から拾った名前を検索先へ自動で送ります。写真も許可した場合は記事名と画像名をWikimediaに送ります。話者が不明な場合の自分の発言、未公開の名前や同席者の名前も誤って送る可能性があります。プライベート・保存しない会話でも検索とAIの回数を使います。
                </p>
              </ion-label>
            </ion-toggle>
          </ion-item>
        )}
      </ion-list>
      <ion-list inset={true}>
        <ion-item>
          <ion-toggle
            checked={m.silencePrompt}
            disabled={ro || busy}
            data-field="silencePrompt"
            onionChange={(e: Event) => set('silencePrompt', evChecked(e))}
          >
            <ion-label>
              沈黙のときに話題を出す
              <p>30秒話が止まると、一度だけ話題を出します</p>
            </ion-label>
          </ion-toggle>
        </ion-item>
        <ion-item>
          <ion-select
            label="まとめの間隔"
            interface="popover"
            value={m.recapIntervalMin}
            disabled={ro || busy}
            data-field="recapIntervalMin"
            onionChange={(e: Event) => set('recapIntervalMin', Number(evValue(e)))}
          >
            {(RECAP.includes(m.recapIntervalMin) ? RECAP : [...RECAP, m.recapIntervalMin]).map((n) => (
              <ion-select-option key={n} value={n}>
                {n === 0 ? 'オフ' : `${n}分`}
              </ion-select-option>
            ))}
          </ion-select>
        </ion-item>
        <ion-item>
          <ion-select
            label="ヒントの言語"
            interface="popover"
            value={m.outputLanguage}
            disabled={ro || busy}
            data-field="outputLanguage"
            onionChange={(e: Event) => set('outputLanguage', evValue(e))}
          >
            {(LANGS.some((l) => l.value === m.outputLanguage)
              ? LANGS
              : [...LANGS, { value: m.outputLanguage, label: m.outputLanguage }]
            ).map((l) => (
              <ion-select-option key={l.value} value={l.value}>
                {l.label}
              </ion-select-option>
            ))}
          </ion-select>
        </ion-item>
        <ion-item>
          <ion-toggle
            disabled={busy}
            checked={m.noSave}
            data-field="noSave"
            onionChange={(e: Event) => {
              const value = evChecked(e)
              set('noSave', value)
              if (value) {
                set('vaultAuto', undefined)
                set('hindsight', undefined)
              }
            }}
          >
            <ion-label>
              保存しない
              <p>ヒントは出しますが、会話は記録しません</p>
            </ion-label>
          </ion-toggle>
        </ion-item>
      </ion-list>
      {!env.controller.demo && stored && (settings.chesly || stored.inboxes) && (
        <InboxPanel mode={stored} disabled={busy || dirty} />
      )}
      {!env.controller.demo && generated && !stored && (
        <Hint>保管庫への自動保存は、この案を保存してから設定できます。</Hint>
      )}
      {!env.controller.demo && (!generated || stored) && (
        <ion-list inset={true}>
          <ion-item>
            <ion-toggle
              data-field="vaultAuto"
              checked={!!m.vaultAuto && !m.noSave}
              disabled={busy || (!m.vaultAuto && (settings.privateMode || m.noSave))}
              onionChange={(e: Event) =>
                set('vaultAuto', evChecked(e) ? { mode: m.id, consent: crypto.randomUUID() } : undefined)
              }
            >
              保管庫に自動保存
            </ion-toggle>
          </ion-item>
          <Hint>
            このモードで新しく始めた会話の終了時に、マイクの確定発言を端末内のノートにします。会話を削除してもノートは残ります。モードを保存すると、このモードと同じ名前のほかのモードも含め、フォルダへの自動コピーが解除されます。必要なら「Obsidian
            保管庫」で設定し直してください。
          </Hint>
        </ion-list>
      )}
      {!env.controller.demo && connection && (
        <ion-list inset={true}>
          <ion-item>
            <ion-toggle
              data-field="hindsight"
              checked={granted && !m.noSave}
              disabled={busy || (!eligible && !granted)}
              onionChange={(e: Event) => {
                const enabled = evChecked(e)
                if (enabled && !eligible) return
                set(
                  'hindsight',
                  enabled ? { mode: m.id, revision: connection.revision, consent: crypto.randomUUID() } : undefined,
                )
              }}
            >
              Hindsightへ自動送信
            </ion-toggle>
          </ion-item>
          <Hint>
            保存後に始めた会話のマイクの発言を会話終了時に送ります。プライベート中や「保存しない」では送りません。接続設定を保存し直したら再度許可してください。
          </Hint>
        </ion-list>
      )}
      <ion-list inset={true} data-testid="quick-action-list">
        <ion-list-header>
          <ion-label>クイック操作</ion-label>
        </ion-list-header>
        {m.quickActions.map((q, i) => (
          <ion-item-group key={q.id}>
            <ion-item>
              <ion-input
                label="ラベル"
                value={q.label}
                maxlength={8}
                disabled={ro || busy}
                ref={invalid(err(`quickActions.${i}.label`))}
                errorText={err(`quickActions.${i}.label`)}
                data-field={`qa-label-${i}`}
                onionInput={(e: Event) => setQa(i, { label: evValue(e) })}
              />
              {ro ? null : (
                <ion-button
                  slot="end"
                  fill="clear"
                  color="danger"
                  aria-label="削除"
                  disabled={busy}
                  data-testid={`qa-remove-${i}`}
                  onClick={() => setActions(m.quickActions.filter((_, j) => j !== i))}
                >
                  <ion-icon slot="icon-only" name="trash-outline" />
                </ion-button>
              )}
            </ion-item>
            <ion-item>
              <ion-textarea
                label="AIへの指示"
                labelPlacement="stacked"
                autoGrow={true}
                value={q.prompt}
                maxlength={500}
                disabled={ro || busy}
                ref={invalid(err(`quickActions.${i}.prompt`))}
                errorText={err(`quickActions.${i}.prompt`)}
                data-field={`qa-prompt-${i}`}
                onionInput={(e: Event) => setQa(i, { prompt: evValue(e) })}
              />
            </ion-item>
          </ion-item-group>
        ))}
        {ro ? null : (
          <ion-item
            button={m.quickActions.length < QUICK_ACTION_MAX}
            disabled={busy || m.quickActions.length >= QUICK_ACTION_MAX}
            detail={false}
            data-testid="qa-add"
            onClick={() =>
              m.quickActions.length < QUICK_ACTION_MAX &&
              setActions([...m.quickActions, { id: newId('qa'), label: '', prompt: '' }])
            }
          >
            <ion-icon slot="start" name="add-outline" color="primary" />
            <ion-label color="primary">クイック操作を追加（最大{QUICK_ACTION_MAX}個）</ion-label>
          </ion-item>
        )}
      </ion-list>
      {stored ? (
        <ion-list inset={true}>
          <ion-item button={true} disabled={busy} detail={false} onClick={duplicate} data-testid="duplicate-mode">
            <ion-label color="primary">複製して新しいモードを作る</ion-label>
          </ion-item>
          {ro ? null : (
            <ion-item button={true} disabled={busy} detail={false} onClick={del} data-testid="delete-mode">
              <ion-label color="danger">このモードを削除</ion-label>
            </ion-item>
          )}
        </ion-list>
      ) : null}
    </Page>
  )
}
