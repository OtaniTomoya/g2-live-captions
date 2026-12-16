import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { containsCredential, llmForUse, originOf, redact, unsafeModelLabel, validateLlmRecord } from '../config'
import { participantLabel, type SegmentRow, type SessionRow, saveTranscript, TranscriptExpired } from '../db'
import { type Point, planRecap } from '../recap'
import {
  type Change,
  type Exchange,
  messageSchema,
  recentContext,
  replaceEvery,
  swapAssignments,
} from '../session-chat'
import { evValue, Hint } from './common'
import { EditorVoice } from './dictation'
import { useData, useEnv } from './env'
import { recapLabels, SPEAKER_LABEL } from './format'
import { useOperation } from './recap'

type Props = { session: SessionRow; segments: SegmentRow[] }
type Message = Exchange & { points: Point[] }
const labels = { ask: '質問', edit: '訂正を依頼', literal: '一括置換', swap: '話者を入れ替え' }
type Mode = keyof typeof labels
const pageSize = 20

export function SessionChat(props: Props) {
  const [open, set] = useState(false)
  const { nav, stackTab } = useEnv()
  const panel = useRef<HTMLIonListElement>(null)
  useLayoutEffect(() => {
    if (!open) return
    const leave = () => set(false)
    const stack = panel.current?.closest('ion-nav')
    const unsubscribe = nav.subscribe(() => {
      if (nav.current() !== stackTab) leave()
    })
    stack?.addEventListener('ionNavWillChange', leave)
    return () => {
      unsubscribe()
      stack?.removeEventListener('ionNavWillChange', leave)
    }
  }, [nav, open])
  return (
    <ion-list ref={panel} inset={true} data-testid="session-chat">
      <ion-item button={true} data-testid="open-chat" onClick={() => set(!open)}>
        <ion-label>{open ? '質問を閉じてやり取りを消す' : '会話に質問・訂正'}</ion-label>
      </ion-item>
      {open && <SessionQuestions {...props} />}
    </ion-list>
  )
}
export function SessionQuestions({ session, segments, initial }: Props & { initial?: string }) {
  const attached = initial !== undefined
  const { settings, pendingAI } = useData()
  const [listening, listen] = useState(false)
  const op = useOperation()
  const { env } = op
  const mounted = useRef(true)
  useLayoutEffect(
    () => () => {
      mounted.current = false
    },
    [],
  )
  function notify(message: string) {
    if (!env.store.active()) return
    if (mounted.current && env.nav.current() === env.stackTab) op.report(message)
    else env.overlays.toast(message, 'danger')
  }
  const [messages, setMessages] = useState<Message[]>([])
  const [mode, select] = useState<Mode>('ask')
  const [input, type] = useState(initial ?? '')
  const [before, first] = useState('')
  const [after, second] = useState('')
  const [changes, preview] = useState<Change[]>([])
  const [page, move] = useState(0)

  const roster = session.participants ?? []
  const assignedIds = useMemo(() => new Set(segments.map((row) => row.participantId)), [segments])
  const assigned = roster.filter((person) => assignedIds.has(person.id))
  const revision = session.transcriptRevision ?? 0
  const counts = useMemo(() => {
    try {
      const plan = planRecap(segments)
      return { ask: plan.calls, edit: plan.windows.length }
    } catch {
      return { ask: 0, edit: 0 }
    }
  }, [segments])
  const ai = mode === 'ask' || mode === 'edit'
  const context = recentContext(messages)
  const provider = llmForUse(settings, 'actions')
  const target = provider ? originOf(provider.endpoint.baseUrl) + '　' + provider.model : ''
  const sensitive = attached && containsCredential(input, settings)
  const ready =
    (!attached || !unsafeModelLabel(target, settings)) &&
    !!env.controller.makeDraft &&
    settings.display.showSupport &&
    !!provider &&
    !validateLlmRecord(provider).length &&
    !pendingAI
  const locked = op.busy
  const describe = (turn: number) => {
    const row = segments[turn - 1]!
    return (
      '発言' +
      turn +
      '　' +
      new Date(row.at).toLocaleString('ja-JP') +
      '　' +
      redact(
        participantLabel(roster, row.participantId) ??
          (row.speaker === 'unknown' ? '話者不明' : SPEAKER_LABEL[row.speaker]),
        settings,
      )
    )
  }
  function local() {
    try {
      const proposals =
        mode === 'literal' ? replaceEvery(segments, before, after) : swapAssignments(segments, before, after)
      preview(proposals)
      op.report(proposals.length ? '変更内容を確認してください。' : '対象がありません。指定を確認してください。')
    } catch {
      op.report('置換範囲が重なるか、変更後の発言が無効です。内容と長さを確認してください。')
    }
  }
  function send(e: Event) {
    if (listening || locked || changes.length) return
    move(0)
    if (mode !== 'ask' && mode !== 'edit') return local()
    const question = messageSchema.safeParse(input)
    const request = env.controller.makeDraft
    if (sensitive || env.store.get().settings !== settings || !ready || !question.success || !request || !counts[mode])
      return
    const chat = { kind: mode, question: question.data, context } as const
    void op.run(e, async (signal, active) => {
      const result = await request(
        { sessionId: session.id, revision, chat, ...(attached ? { attached: true } : {}) },
        signal,
        (spent, total) => op.report('確認中です。AIの利用回数 ' + spent + ' / ' + total + '回'),
      )
      const valid = active()
      const message =
        !valid && (result.answer || result.changes) ? '処理を中止し、結果を破棄しました。' : result.message
      notify(message + '　今回の利用回数 ' + result.spent + '回')
      if (!valid) return
      if (result.answer) {
        const answer = result.answer.map((p) => recapLabels[p.kind] + '　' + p.text).join('\n')
        setMessages([...messages.slice(-11), { question: chat.question, answer, points: result.answer }])
        type('')
      }
      if (result.changes) preview(result.changes)
    })
  }
  function apply(e: Event) {
    if (locked || !changes.length) return
    void op.run(e, async (_, active) => {
      try {
        const status = await saveTranscript(
          env.store.db,
          session.id,
          revision,
          roster,
          changes.map((c) => c.edit),
          active,
        )
        if (!env.store.active()) return
        if (status === 'saved') {
          env.overlays.toast('訂正を保存しました。')
          await env.store.refreshSessions().catch(() => {})
          return
        }
        notify(
          status === 'expired'
            ? '保存を中止しました。訂正は反映されていません。'
            : '会話が変更されたか、訂正内容が無効です。最新の発言を確認してください。',
        )
      } catch (error) {
        if (env.store.active())
          notify(
            error instanceof TranscriptExpired
              ? '保存を中止しました。訂正は反映されていません。'
              : '訂正を保存できませんでした。',
          )
      }
    })
  }
  const unavailable = ai
    ? sensitive || !ready || !counts[mode] || !messageSchema.safeParse(input).success
    : !before.trim() || !after.trim() || before === after || before.length > 500 || after.length > 500
  return (
    <>
      <Hint>
        この会話の発言だけを根拠にします。質問と回答は保存されません。
        {attached ? '添付を外すとやりとりが消えます。' : '閉じると訂正案も消えます。'}
      </Hint>
      {(session.saveIncomplete || session.gaps.length > 0) && (
        <Hint>記録に抜けがあります。回答内容を発言と照らし合わせてください。</Hint>
      )}
      {messages.map((m) => (
        <ion-item>
          <ion-label style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
            <h2>{m.question}</h2>
            {m.points.map((p) => (
              <div>
                <p>
                  {recapLabels[p.kind]}　{p.text}
                </p>
                {p.sources.map((s) => (
                  <p>
                    {describe(s.turn)}「{s.quote}」
                  </p>
                ))}
              </div>
            ))}
          </ion-label>
        </ion-item>
      ))}
      {changes.length === 0 && (
        <>
          {!attached && (
            <ion-item>
              <ion-select
                label="操作"
                interface="popover"
                data-testid="chat-mode"
                disabled={locked}
                value={mode}
                onionChange={(e: Event) => {
                  if (locked) return
                  select(evValue(e) as Mode)
                  first('')
                  second('')
                  op.report('')
                }}
              >
                {Object.entries(labels).map(([value, label]) => (
                  <ion-select-option value={value}>{label}</ion-select-option>
                ))}
              </ion-select>
            </ion-item>
          )}
          {ai ? (
            <>
              <Hint>
                {!settings.display.showSupport ? (
                  'AIを使うには会話サポートをオンにしてください。'
                ) : pendingAI ? (
                  'AI設定を保存中です。'
                ) : !ready ? (
                  'クイック操作用のAIとキーを設定してください。'
                ) : !counts[mode] ? (
                  '質問や訂正に使える確定発言がありません。'
                ) : attached ? (
                  <span style={{ overflowWrap: 'anywhere' }}>
                    送信先　{target}　最大{counts.ask}回。料金がかかる場合があります。
                  </span>
                ) : (
                  (provider?.label || '既定のAI') + '　' + provider?.model + '　最大' + counts[mode] + '回'
                )}
              </Hint>
              <Hint>
                {mode === 'edit' ? '訂正依頼' : '質問'}
                は1,000文字以内です。絵文字などは複数文字分になります。入力した内容、直近{context.length}
                件のやり取り、{attached ? '訂正を反映した全発言' : '発言'}をAIに送ります。
                {mode === 'edit'
                  ? 'AIは個別の訂正案を出します。すべての一致を直すには「一括置換」を選んでください。'
                  : '回答が誤っている場合があります。'}
              </Hint>
              <ion-item>
                <ion-textarea
                  label={mode === 'edit' ? '変更前と変更後を指定' : '質問（1,000文字以内）'}
                  labelPlacement="stacked"
                  autoGrow={true}
                  rows={2}
                  disabled={locked}
                  data-testid="chat-input"
                  value={input}
                  onionInput={(e: Event) => type(evValue(e))}
                />
              </ion-item>
              {attached && <EditorVoice listening={listen} disabled={locked} useText={type} />}
              {sensitive && <Hint>キーを含む可能性があるため送信できません。</Hint>}
              {input.trim().length > 1000 && <Hint>1,000文字以内で入力してください。</Hint>}
            </>
          ) : (
            <>
              <Hint>
                {mode === 'literal'
                  ? '端末内で文字が完全に一致する箇所をすべて置換します。各500文字以内です。絵文字などは複数文字分になります。'
                  : assigned.length < 2
                    ? '先に文字起こしの編集で2人以上に発言を割り当ててください。'
                    : '端末内で2人の発言の割り当てを入れ替えます。'}
              </Hint>
              {mode === 'literal' && (before.length > 500 || after.length > 500) && (
                <Hint>変更前と変更後はそれぞれ500文字以内で入力してください。</Hint>
              )}
              {(mode === 'literal' || assigned.length >= 2) &&
                [first, second].map((set, i) => (
                  <ion-item>
                    {mode === 'literal' ? (
                      <ion-input
                        data-testid={'chat-field-' + i}
                        label={i ? '変更後' : '変更前'}
                        value={i ? after : before}
                        disabled={locked}
                        onionInput={(e: Event) => set(evValue(e))}
                      />
                    ) : (
                      <ion-select
                        data-testid={'chat-person-' + i}
                        label={i ? '2人目' : '1人目'}
                        interface="popover"
                        value={i ? after : before}
                        disabled={locked}
                        onionChange={(e: Event) => set(evValue(e))}
                      >
                        {assigned.map((p) => (
                          <ion-select-option value={p.id}>{participantLabel(roster, p.id)}</ion-select-option>
                        ))}
                      </ion-select>
                    )}
                  </ion-item>
                ))}
            </>
          )}
          <ion-button fill="clear" data-testid="chat-send" disabled={listening || unavailable || locked} onClick={send}>
            {mode === 'ask' ? '質問する' : mode === 'edit' ? '訂正案を作成' : '変更内容を確認'}
          </ion-button>
        </>
      )}
      {op.status}
      {changes.length > 0 && (
        <>
          <Hint>
            {changes.length}発言・{changes.reduce((n, c) => n + c.count, 0)}
            か所。適用すると保存済みの要約とこの画面の質問・下書きは消えます。会話名のAI案・用語候補も消えます。既存の議事録ややることは書き換えません。
          </Hint>
          {mode === 'swap' &&
            [before, after].map((id) => (
              <Hint>
                {participantLabel(roster, id)}
                {'　'}
                {changes.filter((c) => segments[c.turn - 1]?.participantId === id).length}発言
              </Hint>
            ))}
          {changes.slice(page, page + pageSize).map(({ turn, count, edit }) => {
            const row = segments[turn - 1]!
            return (
              <ion-item>
                <ion-label style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  <h2>
                    {describe(turn)}　{count}か所
                  </h2>
                  {mode === 'swap' ? (
                    <>
                      <p>変更後　{participantLabel(roster, edit.participantId)}</p>
                      <p>{row.editedText ?? row.text}</p>
                    </>
                  ) : (
                    <>
                      <p>変更前　{row.editedText ?? row.text}</p>
                      <p>変更後　{edit.editedText}</p>
                    </>
                  )}
                </ion-label>
              </ion-item>
            )
          })}
          {page > 0 && (
            <ion-button fill="clear" onClick={() => move(page - pageSize)}>
              前の20件
            </ion-button>
          )}
          {page + pageSize < changes.length && (
            <ion-button fill="clear" onClick={() => move(page + pageSize)}>
              次の{Math.min(pageSize, changes.length - page - pageSize)}件
            </ion-button>
          )}
          <ion-button data-testid="chat-apply" disabled={locked} onClick={apply}>
            すべて適用
          </ion-button>
          <ion-button
            fill="clear"
            disabled={locked}
            data-testid="chat-cancel"
            onClick={() => {
              preview([])
              op.report('')
            }}
          >
            取り消す
          </ion-button>
        </>
      )}
    </>
  )
}
