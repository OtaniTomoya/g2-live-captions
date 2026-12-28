import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import {
  correction,
  participantLabel,
  participantName,
  type SegmentRow,
  type SessionRow,
  saveTranscript,
  type TranscriptEdit,
  TranscriptExpired,
} from '../db'
import { size as PAGE, SpeechPager, useCleanup } from './cleanup'
import { evChecked, evValue, Hint, Page } from './common'
import { useEnv } from './env'
import { fmtTime, SPEAKER_LABEL } from './format'
import { inTransition } from './nav'
import { PreparedReview } from './postprocess'

const EXPIRED = '画面が切り替わったため保存できませんでした。'

type Props = {
  terms?: import('../transcript/review').Term[]
  unavailable: string | null
  retry: () => void
  session: SessionRow
  segments: SegmentRow[]
  reload: () => void
}
export function TranscriptDraft({ session, segments, terms = [], reload, unavailable, retry }: Props) {
  const env = useEnv()
  const [base] = useState({ session, segments })
  const [people, setPeople] = useState(base.session.participants ?? [])
  const [changes, update] = useState(new Map<number, TranscriptEdit>())
  const [selected, select] = useState(new Set<number>())
  const [start, move] = useState(0)
  const [swap, setSwap] = useState('')
  const [saving, busy] = useState(false)
  const [message, report] = useState('')
  const mounted = useRef(true)
  useLayoutEffect(
    () => () => {
      mounted.current = false
    },
    [],
  )
  const stale = base.session.transcriptRevision !== session.transcriptRevision
  const locked = saving || stale || !!unavailable
  const cleanup = useCleanup(base.segments, people, changes, update, locked)
  const valid =
    people.every((p) => participantName.safeParse(p.name).success) &&
    Array.from(changes.values()).every((c) => c.editedText === undefined || correction.safeParse(c.editedText).success)
  function value(row: SegmentRow): TranscriptEdit {
    const id = row.id!
    return changes.get(id) ?? { id, participantId: row.participantId, editedText: row.editedText }
  }
  function assign(change: (current: TranscriptEdit) => string | undefined) {
    const next = new Map(changes)
    for (const row of base.segments) {
      const current = value(row)
      const participantId = change(current)
      if (current.participantId !== participantId) next.set(current.id, { ...current, participantId })
    }
    update(next)
    select(new Set())
  }
  function edit(row: SegmentRow, text: string) {
    const current = value(row)
    update(new Map(changes).set(current.id, { ...current, editedText: text === row.text ? undefined : text }))
  }
  async function save(e: Event) {
    if (locked || !valid || cleanup.pending) return
    const page = (e.currentTarget as HTMLElement).closest<HTMLElement>('.ion-page')
    const tab = env.nav.current()
    const active = () => env.store.active() && mounted.current && !!page?.isConnected && !inTransition(page)
    let committed = false
    function failure(text: string) {
      if (!env.store.active()) return
      if (
        !inTransition(page) &&
        mounted.current &&
        env.nav.current() === tab &&
        page?.isConnected &&
        !page.hidden &&
        !page.classList.contains('ion-page-hidden')
      )
        report(text)
      else env.overlays.toast(text, 'danger')
    }
    busy(true)
    report('')
    try {
      const result = await saveTranscript(
        env.store.db,
        session.id,
        base.session.transcriptRevision ?? 0,
        people,
        Array.from(changes.values()),
        active,
      )
      if (!env.store.active()) return
      if (result !== 'saved') {
        failure(result === 'expired' ? EXPIRED : '保存できませんでした。会話が変更された可能性があります。')
        return
      }
      committed = true
      if (mounted.current) env.nav.pop(page)
      await env.store.refreshSessions()
    } catch (error) {
      if (!committed)
        failure(error instanceof TranscriptExpired ? EXPIRED : '保存できませんでした。もう一度お試しください。')
    } finally {
      if (!committed && mounted.current) busy(false)
    }
  }
  const footer =
    message || cleanup.pending ? (
      <>
        {' '}
        {message && (
          <div class="ion-padding-horizontal" role="alert" style={{ color: 'var(--ion-color-danger)' }}>
            {message}
          </div>
        )}{' '}
        {cleanup.pending && (
          <div role="status" class="ion-padding-horizontal">
            保存する前に、選んだ変更を下書きに反映するか候補を閉じてください。
          </div>
        )}
      </>
    ) : null
  if (unavailable)
    return (
      <Page title="参加者と発言" back={true} footer={footer}>
        <ion-list inset={true}>
          <ion-item>
            {unavailable === 'failed' ? '会話を読み込めませんでした。下書きを保持しています。' : '確認中…'}
          </ion-item>
          {unavailable === 'failed' && (
            <ion-button fill="clear" onClick={retry}>
              再試行
            </ion-button>
          )}
        </ion-list>
      </Page>
    )
  return (
    <Page
      title="参加者と発言"
      back={true}
      footer={footer}
      end={
        <ion-button data-testid="save-transcript" disabled={locked || !valid || cleanup.pending} onClick={save}>
          保存
        </ion-button>
      }
    >
      {stale && !saving && (
        <ion-list inset={true}>
          <ion-item>別の画面で編集されました。読み直すと下書きは消えます。</ion-item>
          <ion-button fill="clear" onClick={reload}>
            読み直す
          </ion-button>
        </ion-list>
      )}
      <Hint>
        戻ると変更は破棄されます。変更を保存すると以前の要約・会話名のAI案・用語候補は消えます。話者を変更した後は会話の詳細で要約を作り直せます。割り当てた参加者名はテキスト・PDF・Wordの書き出しに含まれます。発言に入力した名前などは、履歴に質問するとAIに送られる場合があります。
      </Hint>
      <ion-list inset={true}>
        {people.map((p, i) => (
          <ion-item key={p.id}>
            <ion-input
              data-person={i}
              label={'話者' + (i + 1)}
              labelPlacement="stacked"
              value={p.name}
              placeholder="名前（80文字以内）"
              disabled={locked}
              onionInput={(e: Event) =>
                setPeople(people.map((person) => (person === p ? { ...p, name: evValue(e) } : person)))
              }
            />
            <ion-button
              slot="end"
              fill="clear"
              disabled={locked}
              onClick={() => {
                setPeople(people.filter((person) => person !== p))
                if (swap === p.id) setSwap('')
                assign((c) => (c.participantId === p.id ? undefined : c.participantId))
              }}
            >
              外す
            </ion-button>
          </ion-item>
        ))}
        <ion-item
          button={true}
          data-testid="add-person"
          disabled={locked}
          onClick={() => setPeople([...people, { id: crypto.randomUUID(), name: '' }])}
        >
          参加者を追加
        </ion-item>
      </ion-list>
      {people.length > 0 && <Hint>参加者を外すと、その人の発言は未割り当てに戻ります。</Hint>}
      {!valid && (
        <Hint>名前は80文字以内、訂正文は2,000文字以内で入力してください。空欄・改行・制御文字は使えません。</Hint>
      )}
      {people.length >= 2 && (
        <ion-list inset={true}>
          <ion-item>
            <ion-select
              interface="popover"
              label="話者を入れ替え"
              disabled={locked}
              value={swap}
              placeholder="1人目"
              onionChange={(e: Event) => setSwap(evValue(e))}
            >
              {people.map((p) => (
                <ion-select-option key={p.id} value={p.id}>
                  {participantLabel(people, p.id)}
                </ion-select-option>
              ))}
            </ion-select>
          </ion-item>
          {swap &&
            people.map(
              (p, i) =>
                p.id !== swap && (
                  <ion-item
                    button={true}
                    disabled={locked}
                    data-swap={i}
                    key={p.id}
                    onClick={() => {
                      assign((c) =>
                        c.participantId === swap ? p.id : c.participantId === p.id ? swap : c.participantId,
                      )
                      setSwap('')
                    }}
                  >
                    {participantLabel(people, p.id)}と入れ替える
                  </ion-item>
                ),
            )}
        </ion-list>
      )}
      <Hint>
        発言にチェックを付けると、まとめて話者を指定できます。編集しても元の発言は残り、議事録やキューは更新されません。
      </Hint>
      {selected.size > 0 && (
        <ion-list inset={true}>
          <ion-item-divider>{selected.size}件の発言に割り当てる話者</ion-item-divider>
          {people.map((p, i) => (
            <ion-item
              key={p.id}
              button={true}
              data-assign={i}
              disabled={locked}
              onClick={() => assign((c) => (selected.has(c.id) ? p.id : c.participantId))}
            >
              {participantLabel(people, p.id)}
            </ion-item>
          ))}
          <ion-item
            button={true}
            disabled={locked}
            onClick={() => assign((c) => (selected.has(c.id) ? undefined : c.participantId))}
          >
            割り当てを解除
          </ion-item>
        </ion-list>
      )}
      <PreparedReview
        hideSuggestions={cleanup.preview}
        session={stale ? base.session : session}
        rows={base.segments}
        terms={stale ? [] : terms}
        locked={locked}
        dirty={!!changes.size || people !== (base.session.participants ?? people)}
        current={(row) => value(row).editedText ?? row.text}
        edit={edit}
        jump={move}
      />
      {cleanup.controls}
      {base.segments.length > PAGE && (
        <ion-list inset={true}>
          <SpeechPager page={start} total={base.segments.length} move={move} testId="speech-next" />
        </ion-list>
      )}
      {base.segments.slice(start, start + PAGE).map((row, i) => {
        const c = value(row)
        const text = c.editedText ?? row.text
        const clean = text.replace(/\s+/gu, ' ').trim()
        const role = row.speaker === 'unknown' ? '話者不明' : SPEAKER_LABEL[row.speaker]
        return (
          <ion-list inset={true} key={c.id}>
            <ion-item>
              <ion-checkbox
                data-speech={i}
                checked={selected.has(c.id)}
                disabled={locked}
                onionChange={(e: Event) => {
                  const next = new Set(selected)
                  if (evChecked(e)) next.add(c.id)
                  else next.delete(c.id)
                  select(next)
                }}
              >
                <span style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                  発言{start + i + 1}
                  {'　'}
                  {fmtTime(row.at)}　{row.source === 'tab' && 'タブ・'}
                  {role}　{participantLabel(people, c.participantId) ?? '未割り当て'}
                </span>
              </ion-checkbox>
            </ion-item>
            <ion-item>
              <ion-textarea
                data-text={i}
                label="発言"
                labelPlacement="stacked"
                autoGrow={true}
                disabled={locked}
                value={text}
                onionInput={(e: Event) => edit(row, evValue(e))}
              />
            </ion-item>
            {clean !== text && (
              <ion-item button={true} disabled={locked} onClick={() => edit(row, clean)}>
                空白を整理して確認
              </ion-item>
            )}
            {c.editedText !== undefined && (
              <ion-item button={true} data-restore={i} disabled={locked} onClick={() => edit(row, row.text)}>
                元に戻す　{row.text}
              </ion-item>
            )}
          </ion-list>
        )
      })}
    </Page>
  )
}
