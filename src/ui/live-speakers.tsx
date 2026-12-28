import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { containsCredential } from '../config'
import { participantLabel, participantName } from '../db'
import { evChecked, evValue, Hint, WarnCard } from './common'
import type { LiveSession } from './controller'
import { useData, useEnv } from './env'
import { fmtTime, SPEAKER_LABEL } from './format'
import { inTransition } from './nav'
import { useOperation } from './recap'

export function SpeakerPanel({ live }: { live: LiveSession }) {
  const [open, toggle] = useState(false)
  return open ? (
    <SpeakerEditor live={live} clear={() => toggle(false)} />
  ) : (
    <>
      <Hint>話者を登録すると「話者2は山田」のように入力して改名できます。質問は末尾に「？」を付けてください。</Hint>
      <ion-button data-testid="edit-speakers" fill="clear" onClick={() => toggle(true)}>
        発言に話者名を付ける
      </ion-button>
    </>
  )
}

export function SpeakerEditor({
  live,
  command,
  clear,
}: {
  live: LiveSession
  command?: { target: number; name: string }
  clear: () => void
}) {
  const env = useEnv()
  const { settings } = useData()
  const [base] = useState(live)
  const people = base.participants ?? []
  const [lines, refresh] = useState(() => live.transcript.filter((s) => s.final).reverse())
  const [page, move] = useState(0)
  const [ids, select] = useState(new Set<number>())
  const [choice, choose] = useState(people.length + 1)
  const [draft, set] = useState('')
  const op = useOperation()
  const [editing, lock] = useState(false)
  const busy = editing || op.busy
  const [failure, report] = useState('')
  const root = useRef<HTMLElement>(null)
  const pending = useRef(false)
  const version = useRef(0)
  useLayoutEffect(
    () => () => {
      version.current++
    },
    [command?.target, command?.name],
  )
  const target = command?.target ?? choice
  const next = people.length + 1
  const name = command?.name ?? (choice === next ? draft : undefined)
  const rename = !!command && target > 0 && target < next
  const missing = live.id !== base.id || live.speakerRevision !== base.speakerRevision
  const invalid =
    target > next || target < 0 || (command && target === 0)
      ? '話者番号は1から順に付けます。次は話者' + next + 'です。'
      : missing
        ? '話者が変更されました。閉じてもう一度選んでください。'
        : name !== undefined && (!participantName.safeParse(name).success || containsCredential(name, settings))
          ? '名前はキーや改行を含めず1〜80文字で入力してください。'
          : ''
  const person = people[target - 1]
  const learn = (e: Event, self: boolean) =>
    op.run(e, async (signal, active) => {
      if (!person || !env.controller.learnVoice) return
      const result = await env.controller.learnVoice(
        { session: base.id, revision: base.speakerRevision ?? 0, participant: person.id, ids: [...ids], self },
        signal,
        active,
        ({ who, seconds, replacing, saving, signal }) =>
          env.overlays.confirm({
            signal,
            header: saving ? (replacing ? '以前の声を置き換えますか' : '声を保存しますか') : '声を登録するご本人へ',
            message:
              who +
              'として登録します。' +
              seconds +
              '秒分の声の特徴、名前、同意日時をこの端末に保存します。設定から削除できます。' +
              (saving
                ? replacing
                  ? '同じご本人の登録であることを確認してください。以前の特徴は消えます。'
                  : '保存すると話者推定は停止します。'
                : '選んだ発言がすべてご本人だけの声であることを確認してください。'),
            destructive: saving && replacing,
            confirm: saving ? (replacing ? '置き換える' : '保存') : '本人が同意して進む',
          }),
      )
      if (active()) op.report(result)
    })
  const save = async () => {
    if (pending.current || invalid || (!rename && !ids.size)) return
    const generation = version.current
    const active = () =>
      generation === version.current &&
      env.store.active() &&
      !!root.current?.isConnected &&
      !root.current.closest('[hidden],.ion-page-hidden,.tab-hidden') &&
      !inTransition(root.current)
    pending.current = true
    lock(true)
    report('')
    try {
      const ok = await env.controller.editSpeakers?.(
        base.id,
        {
          revision: base.speakerRevision ?? 0,
          target,
          lines: rename ? [] : [...ids],
          ...(name === undefined ? {} : { name }),
        },
        active,
      )
      if (!active()) return
      if (ok) {
        clear()
        env.overlays.toast('話者を変更しました。')
      } else report('変更できませんでした。会話や発言を確認し、選び直してください。')
    } catch {
      if (active()) report('話者の変更に失敗しました。もう一度お試しください。')
    } finally {
      pending.current = false
      lock(false)
    }
  }
  return (
    <section ref={root} data-testid="speaker-editor">
      <Hint>
        名前はAIに送りません。
        {live.persisted ? '会話に保存され、書き出しにも表示されます。' : 'この会話の終了時に消えます。'}{' '}
        ここで付けた名前は推定より優先されます。声の学習や以後の発言への自動割り当ては行いません。
      </Hint>
      {command ? (
        <Hint>
          {rename
            ? participantLabel(people, people[target - 1]?.id) + ' の名前を割り当て済みの全発言で変更します。'
            : '選んだ発言に新しい話者を登録します。'}
        </Hint>
      ) : (
        <ion-list inset={true}>
          <ion-item>
            <ion-select
              label="話者"
              value={String(choice)}
              disabled={busy}
              data-testid="speaker-choice"
              onionChange={(e: Event) => choose(Number(evValue(e)))}
            >
              <ion-select-option value={String(next)}>話者{next}を追加</ion-select-option>
              {people.map((p, i) => (
                <ion-select-option key={p.id} value={String(i + 1)}>
                  {participantLabel(people, p.id)}
                </ion-select-option>
              ))}
              <ion-select-option value="0">割り当てを解除</ion-select-option>
            </ion-select>
          </ion-item>
          {choice === next && (
            <ion-item>
              <ion-input
                label="名前"
                data-testid="speaker-name"
                disabled={busy}
                value={draft}
                onionInput={(e: Event) => set(evValue(e))}
              />
            </ion-item>
          )}
        </ion-list>
      )}
      {!rename && (
        <>
          <Hint>確定した発言を選んでください。選択中 {ids.size}件</Hint>
          <ion-button
            fill="clear"
            disabled={busy}
            onClick={() => {
              refresh(live.transcript.filter((s) => s.final).reverse())
              move(0)
              select(new Set())
              report('')
            }}
          >
            選択を消して最新の発言を表示
          </ion-button>
          {lines.length === 0 && <Hint>まだ確定した発言がありません。</Hint>}
          <ion-list inset={true}>
            {lines.slice(page, page + 10).map((line) => (
              <ion-item key={line.id}>
                <ion-checkbox
                  data-line={line.id}
                  checked={ids.has(line.id)}
                  disabled={busy}
                  onionChange={(e: Event) => {
                    const changed = new Set(ids)
                    if (evChecked(e)) changed.add(line.id)
                    else changed.delete(line.id)
                    select(changed)
                  }}
                >
                  <span style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                    {fmtTime(line.at)}　{line.source === 'tab' && 'タブ・'}
                    {participantLabel(people, line.participantId) ??
                      (line.speaker === 'unknown' ? '話者不明' : SPEAKER_LABEL[line.speaker])}
                    <br />
                    {line.text}
                  </span>
                </ion-checkbox>
              </ion-item>
            ))}
          </ion-list>
          {page > 0 && (
            <ion-button fill="clear" onClick={() => move(page - 10)}>
              新しい10件
            </ion-button>
          )}
          {page + 10 < lines.length && (
            <ion-button fill="clear" onClick={() => move(page + 10)}>
              前の10件
            </ion-button>
          )}
        </>
      )}
      {!command && live.voiceState === 'ready' && !missing && (
        <>
          <Hint>
            声を覚えるには、登録済みの話者を選び、その人に割り当てた発言だけにチェックを付けます。自分は90秒、ほかの人は15秒以上必要です。照合中の直近の発話が対象です。
          </Hint>
          {person &&
            ids.size > 0 &&
            lines.every((l) => !ids.has(l.id) || (l.source !== 'tab' && l.participantId === person.id)) && (
              <>
                <ion-button disabled={busy} onClick={(e: Event) => void learn(e, true)}>
                  自分の声を覚える
                </ion-button>
                <ion-button disabled={busy || person.name === '自分'} onClick={(e: Event) => void learn(e, false)}>
                  ほかの人の声を覚える
                </ion-button>
              </>
            )}
        </>
      )}
      {op.status}
      {(invalid || failure) && <WarnCard>{invalid || failure}</WarnCard>}
      {name && !invalid && (
        <Hint>
          話者{target}・{name}
        </Hint>
      )}
      <ion-button
        data-testid="confirm-speakers"
        disabled={busy || !!invalid || live.phase !== 'live' || (!rename && !ids.size)}
        onClick={() => void save()}
      >
        {rename ? '名前を変更' : target ? '選んだ発言に割り当てる' : '割り当てを解除'}
      </ion-button>
      <ion-button fill="clear" disabled={busy} onClick={clear}>
        閉じる
      </ion-button>
    </section>
  )
}
