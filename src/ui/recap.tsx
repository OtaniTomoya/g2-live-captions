import { liveQuery } from 'dexie'
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { agentIssue, agentTypes } from '../agent'
import { llmForUse, originOf, redact, unsafeModelLabel, validateLlmRecord } from '../config'
import { type CueRow, type MinuteRow, participantLabel, type SegmentRow, type SessionRow } from '../db'
import type { Weekly } from '../folder-overview'
import { abortable } from '../llm/client'
import { CAPTIONS_ONLY_ID, TRANSLATE_ID } from '../modes'
import {
  initialRecapSettings,
  planRecap,
  type Recap,
  type RecapSettings,
  type Style,
  selectedRecap as selected,
  styles,
  type Template,
  templates,
} from '../recap'
import type { RecapRequest } from '../recap-job'
import { acceptAction, sameAction, savePreferences, validTemplate } from '../recap-store'
import type { TaskRow } from '../tasks'
import { agentModel, COMMAND_SUCCESS, memoryText, sendCommand, unsupportedMemoryCharacters } from '../terminal'
import { CodeAnswer } from './code-answer'
import { evValue, Hint, Page, WarnCard } from './common'
import { useData, useEnv } from './env'
import { earlierMinute, fmtDateTime, fmtTime, recapLabels, SPEAKER_LABEL, uncitedTimes } from './format'
import { inTransition } from './nav'
import { ActionControls } from './tasks'

function usePreferences() {
  const { store } = useEnv()
  const [attempt, retry] = useState(0)
  const [prefs, set] = useState<RecapSettings | null>()
  useLayoutEffect(() => {
    set(undefined)
    const subscription = liveQuery(
      async () => (await store.db.recapSettings.get('preferences')) ?? initialRecapSettings,
    ).subscribe({ next: set, error: () => set(null) })
    return () => subscription.unsubscribe()
  }, [store, attempt])
  const fallback =
    prefs === null ? (
      <WarnCard action={<ion-button onClick={() => retry(attempt + 1)}>再試行</ion-button>}>
        要約の設定を読み込めませんでした。
      </WarnCard>
    ) : (
      <Hint>要約の設定を読み込んでいます…</Hint>
    )
  return { prefs, fallback }
}

export function useOperation(onWeekly?: (result: Weekly) => void) {
  const env = useEnv()
  const { settings, pendingAI } = useData()
  const provider = llmForUse(settings, 'summary')
  const destination = provider
    ? [provider.label || '既定のAI', originOf(provider.endpoint.baseUrl) ?? '', provider.model]
    : []
  const ready =
    settings.display.showMinutes &&
    !pendingAI &&
    provider &&
    !destination.some((part) => unsafeModelLabel(part, settings)) &&
    !validateLlmRecord(provider).length &&
    env.controller.generateRecap
  const info = !settings.display.showMinutes
    ? '設定で議事録をオンにしてください。'
    : pendingAI
      ? 'AI設定を保存中です。'
      : !ready
        ? '議事録用のAIとキーを設定してください。'
        : destination.join('　')
  const current = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, report] = useState('')
  const [sharing, setSharing] = useState(false)
  const stop = () => current.current?.abort()
  useLayoutEffect(() => stop, [])
  async function run(e: Event, task: (signal: AbortSignal, active: () => boolean) => Promise<void>, share = false) {
    const page = (e.currentTarget as HTMLElement).closest<HTMLElement>('.ion-page')
    const origin = page?.closest('ion-tab')?.getAttribute('data-tab')
    const tabs = page?.closest('ion-tabs')
    const nav = page?.closest('ion-nav')
    if (current.current || !page) return
    const abort = new AbortController()
    const active = () =>
      !abort.signal.aborted &&
      env.store.active() &&
      !document.hidden &&
      page.isConnected &&
      !page.closest('[hidden],.ion-page-hidden,.tab-hidden') &&
      !inTransition(page) &&
      origin === env.nav.current()
    if (!active()) return
    current.current = abort
    setSharing(share)
    const hide = () => {
      if (document.hidden) stop()
    }
    const unsubscribe = env.nav.subscribe(() => {
      if (origin !== env.nav.current()) stop()
    })
    tabs?.addEventListener('ionTabsWillChange', stop)
    nav?.addEventListener('ionNavWillChange', stop)
    window.addEventListener('pagehide', stop)
    document.addEventListener('visibilitychange', hide)
    setBusy(true)
    report('')
    try {
      await task(abort.signal, active)
    } catch {
      report(abort.signal.aborted ? '操作を中止しました。' : '処理できませんでした。もう一度お試しください。')
    } finally {
      unsubscribe()
      tabs?.removeEventListener('ionTabsWillChange', stop)
      nav?.removeEventListener('ionNavWillChange', stop)
      window.removeEventListener('pagehide', stop)
      document.removeEventListener('visibilitychange', hide)
      current.current = null
      setBusy(false)
    }
  }
  const generate = (e: Event, request: RecapRequest, preview?: (draft: Pick<Template, 'name' | 'guidance'>) => void) =>
    run(e, async (signal, active) => {
      if (!ready) return
      if (settings !== env.store.get().settings) return report('設定が変わりました。送信先を確認してください。')
      const result = await ready(request, signal, (spent, total) =>
        report('作成中です。AIの利用回数 ' + spent + ' / ' + total + '回'),
      )
      if (result.weekly && active()) onWeekly?.(result.weekly)
      if (result.draft && active()) preview?.(result.draft)
      report(result.message + '　今回の利用回数 ' + result.spent + '回')
    })
  const status = (
    <>
      <div class="hint" role="status">
        {notice}
      </div>
      {busy && (
        <ion-button fill="clear" onClick={stop}>
          中止
        </ion-button>
      )}
    </>
  )
  return { env, run, busy, report, sharing, status, stop, info, generate, ready: !!ready }
}

function Choices({
  prefs,
  id,
  style,
  change,
  disabled,
}: {
  prefs: RecapSettings
  id: string
  style: Style
  change: (e: Event, id: string, style: Style) => void
  disabled: boolean
}) {
  return (
    <>
      <ion-item>
        <ion-select
          label="テンプレート"
          data-testid="recap-template"
          disabled={disabled}
          value={id}
          cancelText="取消"
          okText="選択"
          onionChange={(e: Event) => change(e, evValue(e), style)}
        >
          {[...templates, ...prefs.custom].map((t) => (
            <ion-select-option key={t.id} value={t.id}>
              {t.category}｜{t.name}
            </ion-select-option>
          ))}
        </ion-select>
      </ion-item>
      <ion-item>
        <ion-select
          label="文体"
          disabled={disabled}
          value={style}
          cancelText="取消"
          okText="選択"
          onionChange={(e: Event) => change(e, id, evValue(e) as Style)}
        >
          {styles.map((s) => (
            <ion-select-option key={s} value={s}>
              {s}
            </ion-select-option>
          ))}
        </ion-select>
      </ion-item>
    </>
  )
}
export function RecapPreferences() {
  const { prefs, fallback } = usePreferences()
  const { modes } = useData()
  const op = useOperation()
  const available = modes.filter((m) => m.id !== CAPTIONS_ONLY_ID && m.id !== TRANSLATE_ID)
  const [id, select] = useState('')
  const mode = available.find((m) => m.id === id) ?? available[0]
  const [draft, set] = useState<{ template: Template }>()
  const [description, describe] = useState('')
  if (!prefs)
    return (
      <Page title="要約の設定" back={true}>
        {fallback}
      </Page>
    )
  const save = (e: Event, next: RecapSettings, close = false, remove = false) =>
    op.run(e, async (_, active) => {
      if (
        remove &&
        !(await op.env.overlays.confirm({
          header: 'テンプレートを削除しますか',
          message: 'この設定を使うモードは標準の要約に戻ります。保存済みの要約は残ります。',
          destructive: true,
          confirm: '削除',
        }))
      )
        return
      if (!active()) return
      if (await savePreferences(op.env.store.db, next, active)) {
        if (close) set(undefined)
        op.report(remove ? '削除しました。' : '保存しました。')
      } else op.report('設定が変更されました。最新の内容を確認してください。')
    })
  const edit = (template: Template) => {
    set({ template })
    describe('')
    op.report('')
  }
  const t = draft?.template
  const conflict = t && t.version > 0 && prefs.custom.find((c) => c.id === t.id)?.version !== t.version
  const patch = (changes: Partial<Template>) => {
    if (draft) set({ ...draft, template: { ...draft.template, ...changes } })
  }
  return (
    <Page title="要約の設定" back={true}>
      {!draft && mode && (
        <>
          <ion-list inset={true}>
            <ion-item>
              <ion-select
                label="モード"
                value={mode.id}
                disabled={op.busy}
                cancelText="取消"
                okText="選択"
                onionChange={(e: Event) => select(evValue(e))}
              >
                {available.map((m) => (
                  <ion-select-option key={m.id} value={m.id}>
                    {m.category || 'その他'}｜{m.name}
                    {available.filter((a) => a.name === m.name).length > 1
                      ? '（' + (available.filter((a) => a.name === m.name).indexOf(m) + 1) + '）'
                      : ''}
                  </ion-select-option>
                ))}
              </ion-select>
            </ion-item>
            <Choices
              prefs={prefs}
              {...selected(prefs, mode.id)}
              disabled={op.busy}
              change={(e, templateId, style) =>
                save(e, {
                  ...prefs,
                  defaults: [
                    ...prefs.defaults.filter((d) => d.modeId !== mode.id),
                    { modeId: mode.id, templateId, style },
                  ],
                })
              }
            />
          </ion-list>
          <Hint>モードごとに変更を自動保存します。</Hint>
        </>
      )}
      {draft && t ? (
        <>
          <ion-list inset={true}>
            <ion-item>
              <ion-textarea
                label="作りたい要約の説明"
                labelPlacement="stacked"
                disabled={op.busy}
                autoGrow={true}
                value={description}
                onionInput={(e: Event) => describe(evValue(e))}
              />
            </ion-item>
            <ion-button
              fill="clear"
              disabled={op.busy || !op.ready || !description.trim() || description.length > 500}
              onClick={(e: Event) => op.generate(e, { description, settingsVersion: prefs.version }, patch)}
            >
              説明から案を作成（1回）
            </ion-button>
            <Hint>{op.info}　説明は500文字以内です。案を作成すると下の入力欄を置き換えます。</Hint>
            <ion-item>
              <ion-input
                label="名前"
                data-testid="template-name"
                disabled={op.busy}
                value={t.name}
                onionInput={(e: Event) => patch({ name: evValue(e) })}
              />
            </ion-item>
            <ion-item>
              <ion-textarea
                label="見出しと整理方法"
                data-testid="template-guidance"
                labelPlacement="stacked"
                autoGrow={true}
                disabled={op.busy}
                value={t.guidance}
                onionInput={(e: Event) => patch({ guidance: evValue(e) })}
              />
            </ion-item>
            <Hint>
              重複しない名前を80文字以内、整理方法を1,200文字以内で入力してください。説明は案の作成時に、整理方法は要約時にAIへ送信します。回答にも含まれる場合があります。
            </Hint>
            {conflict && (
              <WarnCard
                action={
                  <ion-button disabled={op.busy} onClick={() => patch({ id: crypto.randomUUID(), version: 0 })}>
                    別名で保存する準備
                  </ion-button>
                }
              >
                編集中にテンプレートが変更または削除されました。下書きは別の名前で保存できます。
              </WarnCard>
            )}
            <ion-button fill="clear" disabled={op.busy} onClick={() => set(undefined)}>
              キャンセル
            </ion-button>
            <ion-button
              data-testid="template-save"
              disabled={op.busy || conflict || !validTemplate(t, prefs, t.id)}
              onClick={(e: Event) =>
                save(
                  e,
                  {
                    ...prefs,
                    custom: [
                      ...prefs.custom.filter((c) => c.id !== t.id),
                      { ...t, name: t.name.trim(), guidance: t.guidance.trim(), version: t.version + 1 },
                    ],
                  },
                  true,
                )
              }
            >
              保存
            </ion-button>
          </ion-list>
        </>
      ) : (
        <ion-list inset={true}>
          <ion-item
            button={true}
            disabled={op.busy}
            data-testid="template-add"
            onClick={() => edit({ id: crypto.randomUUID(), name: '', guidance: '', category: '自作', version: 0 })}
          >
            テンプレートを追加
          </ion-item>
          {prefs.custom.map((c) => (
            <ion-item key={c.id}>
              <ion-label>{c.name}</ion-label>
              <ion-button disabled={op.busy} onClick={() => edit(c)}>
                編集
              </ion-button>
              <ion-button
                color="danger"
                disabled={op.busy}
                onClick={(e: Event) =>
                  save(e, { ...prefs, custom: prefs.custom.filter((x) => x.id !== c.id) }, false, true)
                }
              >
                削除
              </ion-button>
            </ion-item>
          ))}
        </ion-list>
      )}
      {op.status}
    </Page>
  )
}

function ShareRecap({ recap, op }: { recap: Recap; op: ReturnType<typeof useOperation> }) {
  const { settings: s, pendingAI } = useData()
  const { controller, store } = op.env
  const row = s.agents.find((a) => a.id === s.defaultAgentId)
  const [review, ask] = useState<{ text: string; accept: () => void }>()
  const [reply, show] = useState('')
  const payload = memoryText(recap, s)
  const own = useRef<AbortController | null>(null)
  useLayoutEffect(() => {
    show('')
    ask(undefined)
    return () => own.current?.abort()
  }, [s, recap.sessionId, recap.generation, recap.revision, payload])
  if (!row || row.kind === 'model' || s.privateMode || controller.demo || agentIssue(row, s))
    return op.sharing ? op.status : null
  const open = (e: Event) =>
    op.run(
      e,
      async (parent, active) => {
        const job = new AbortController()
        const signal = AbortSignal.any([parent, job.signal])
        const current = () => !signal.aborted && active() && s === store.get().settings && !controller.demo
        if (!current()) return
        show('')
        const text = payload
        if (!text && unsupportedMemoryCharacters(recap))
          return op.report('共有できない文字が含まれています。要約の内容を確認してください。')
        if (!text) return op.report('キーなどを含む可能性があります。要約の内容を確認してください。')
        own.current = job
        try {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(60000)])
          const until = performance.now() + 60000
          const accepted = await abortable(
            new Promise<boolean>((resolve) => ask({ text, accept: () => resolve(true) })),
            deadline,
          ).catch(() => false)
          ask(undefined)
          if (!accepted || deadline.aborted || performance.now() >= until || !current())
            return op.report('送信しませんでした。')
          op.report('回答を待っています。中止しても接続先の処理は続く場合があります。')
          let answer = ''
          const result = await sendCommand(
            store.db,
            s,
            row,
            text,
            signal,
            current,
            (value) => {
              answer = value
            },
            fetch,
            Date.now,
            undefined,
            undefined,
            recap,
          )
          if (!current()) return op.report('受信を終了しました。接続先で実行結果を確認してください。')
          if (result === COMMAND_SUCCESS) show(answer)
          op.report(result === COMMAND_SUCCESS ? '回答を受信しました。保存の有無は接続先で確認してください。' : result)
        } finally {
          own.current = null
          ask(undefined)
        }
      },
      true,
    )
  return (
    <div data-testid="memory-share" style={{ padding: '0 16px' }}>
      <ion-button fill="outline" disabled={op.busy || pendingAI} data-testid="review-memory" onClick={open}>
        要約をエージェントに送る前に確認
      </ion-button>
      {review && (
        <ion-card>
          <ion-card-header>
            <ion-card-title>
              接続{s.agents.indexOf(row) + 1}　{redact(row.label, s)}
            </ion-card-title>
          </ion-card-header>
          <ion-card-content style={{ overflowWrap: 'anywhere' }}>
            <p>
              {agentTypes[row.kind]}　{agentModel(row)}
            </p>
            <p>{row.endpoint.baseUrl}</p>
            <p>
              次の要約の記憶を依頼します。関係者の同意を確認してください。接続先で操作が実行されたり、料金がかかったりすることがあります。このアプリで削除しても接続先の記録は消えません。送信後は取り消せません。
            </p>
            <p data-testid="memory-payload" style={{ whiteSpace: 'pre-wrap' }}>
              {review.text}
            </p>
            <ion-button data-testid="send-memory" onClick={review.accept}>
              この内容で送信
            </ion-button>
            <ion-button fill="clear" onClick={op.stop}>
              送らない
            </ion-button>
          </ion-card-content>
        </ion-card>
      )}
      {op.sharing && op.status}
      {reply && (
        <ion-card>
          <ion-card-header>
            <ion-card-title>接続{s.agents.indexOf(row) + 1} の回答</ion-card-title>
            <p>記憶されたかどうかは接続先で確認してください。</p>
          </ion-card-header>
          <ion-card-content style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{reply}</ion-card-content>
        </ion-card>
      )}
    </div>
  )
}

export function RecapPanel({
  session,
  segments,
  recap,
  cues,
  minutes,
  tasks,
}: {
  session: SessionRow
  segments: SegmentRow[]
  recap?: Recap
  minutes: MinuteRow[]
  tasks: TaskRow[]
  cues: CueRow[]
}) {
  const { prefs, fallback } = usePreferences()
  const op = useOperation()
  const { modes } = useData()
  const [override, choose] = useState<{ id: string; style: Style }>()
  const count = useMemo(() => {
    try {
      return planRecap(segments, session.gaps, session.participants ?? []).calls
    } catch {
      return 0
    }
  }, [segments, session.gaps, session.participants])
  if (session.endedAt === null || !segments.length) return null
  if (!prefs) return fallback
  const selectedMode = modes.find((m) => m.id === session.modeId)
  const choice =
    override && [...templates, ...prefs.custom].some((t) => t.id === override.id)
      ? override
      : selected(prefs, selectedMode?.id)
  const byId = new Map(segments.map((s) => [s.id, s]))
  function accept(e: Event, saved: Recap, index: number) {
    return op.run(e, async (_, active) => {
      const add = (separate: boolean) => acceptAction(op.env.store.db, saved, index, separate, active)
      let result = await add(false)
      if (result === 'confirm') {
        if (
          !(await op.env.overlays.confirm({
            header: '同じ内容の項目があります',
            message: '議事録の項目を確認してください。別の項目として追加しますか？',
            confirm: '別に追加',
          }))
        )
          return
        result = await add(true)
      }
      op.report(
        result === 'added'
          ? '議事録に追加しました。'
          : result === 'existing'
            ? '議事録に追加済みです。'
            : '会話が変更されました。',
      )
    })
  }
  return (
    <ion-list inset={true} data-testid="saved-recap">
      <ion-list-header>会話の要約</ion-list-header>
      {session.speakerRecapPending && !recap && (
        <div data-testid="speaker-recap">
          <Hint>
            話者の変更を保存しました。要約にはまだ反映していません。話者名は番号に置き換え、発言の本文は名前を含めて送ります。作成した要約は自動共有しません。以前に共有した内容は送信先に残ります。
          </Hint>
        </div>
      )}
      {recap && (
        <>
          <Hint>
            {recap.template.name} ・ {recap.style} ・ {fmtDateTime(recap.at)}作成
            <br />
            保存済みの{recap.count}発言（{recap.revision ? '編集第' + recap.revision + '版' : '未編集'}
            ）を使用。AIの解釈は引用元と照らし合わせてください。書き出しには要約と出典も含まれます。
          </Hint>
          <ShareRecap recap={recap} op={op} />
          {session.post?.phase === 'done' && (
            <Hint>
              記憶の候補は下の要点・決定・行動です。履歴への質問では元の発言を参照します。重複して登録する必要はありません。
            </Hint>
          )}
          {!!recap.uncited?.length && (
            <WarnCard>
              最終的な引用がない区間（最初と最後の発言開始日時）　{uncitedTimes(recap.uncited)}
              。文字起こしも確認してください。
            </WarnCard>
          )}
          {(Object.keys(recapLabels) as (keyof typeof recapLabels)[]).map((kind) => {
            const items = recap.points.map((point, i) => ({ point, i })).filter(({ point }) => point.kind === kind)
            return items.length ? (
              <details class="recap-group" key={kind} open={kind === 'overview'}>
                <summary>
                  {recapLabels[kind]}（{items.length}）
                </summary>
                {items.map(({ point, i }) => (
                  <div key={i}>
                    <p>{point.text}</p>
                    {point.sources.map((s, j) => {
                      const row = byId.get(s.id)
                      return row ? (
                        <p class="recap-source" key={j}>
                          {fmtDateTime(row.at)}　
                          {participantLabel(session.participants, row.participantId) ??
                            (row.speaker === 'unknown' ? '話者不明' : SPEAKER_LABEL[row.speaker])}
                          「{s.quote}」
                        </p>
                      ) : null
                    })}
                    {kind === 'action' &&
                      minutes
                        .filter((m) => m.kind === 'todo' && m.text === point.text)
                        .map((m) => (
                          <div key={m.id}>
                            <b>
                              {sameAction(m, recap, point) ? '追加済み' : '同じ内容の議事録'}
                              {earlierMinute(session, m) ? '（編集前）' : ''}　{m.accepted ? '要約作成' : '記録'}{' '}
                              {m.accepted ? fmtDateTime(m.at) : fmtTime(m.at)}
                            </b>
                            <ActionControls minute={m} task={tasks.find((t) => t.minuteId === m.id)} />
                          </div>
                        ))}
                    {kind === 'action' && !minutes.some((m) => sameAction(m, recap, point)) && (
                      <ion-button disabled={op.busy} fill="clear" onClick={(e: Event) => accept(e, recap, i)}>
                        議事録のやることに追加
                      </ion-button>
                    )}
                  </div>
                ))}
              </details>
            ) : null
          })}
          {cues.length > 0 && (
            <details class="recap-group">
              <summary>キュー（{cues.length}）</summary>
              {cues.map((c) => (
                <div key={c.id}>
                  <p>
                    {fmtTime(c.at)}　{c.label}　{c.text}
                  </p>
                  {c.code && <CodeAnswer code={c.code} />}
                </div>
              ))}
            </details>
          )}
        </>
      )}
      {session.gaps.length > 0 && <WarnCard>録音が途切れた部分は要約に含まれません。</WarnCard>}
      <Choices prefs={prefs} {...choice} disabled={op.busy} change={(_, id, style) => choose({ id, style })} />
      <Hint>
        今回だけ変更できます。{op.info}　
        {count ? '訂正を反映した発言を送信します。AIの利用は最大' + count + '回です。' : '要約できる発言がありません。'}
      </Hint>
      <ion-item
        button={true}
        disabled={op.busy || !op.ready || !count}
        data-testid="recap-generate"
        onClick={(e: Event) => {
          void op.generate(e, {
            sessionId: session.id,
            revision: session.transcriptRevision ?? 0,
            settingsVersion: prefs.version,
            generation: recap?.generation,
            templateId: choice.id,
            style: choice.style,
          })
          choose(undefined)
        }}
      >
        {recap ? '要約を作り直す' : session.speakerRecapPending ? '話者の変更を反映して要約を作成' : '要約を作成'}
      </ion-item>
      <ion-item button={true} disabled={op.busy} onClick={() => op.env.nav.push(<RecapPreferences />)}>
        要約の設定
      </ion-item>
      {(!op.sharing || !recap) && op.status}
    </ion-list>
  )
}
