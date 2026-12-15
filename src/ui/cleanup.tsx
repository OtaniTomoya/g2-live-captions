import { useLayoutEffect, useState } from 'preact/hooks'
import { participantLabel, type SegmentRow, type SessionRow, type TranscriptEdit } from '../db'
import { type Suggestion, suggestions } from '../transcript/cleanup'
import { evChecked, evValue, Hint } from './common'
import { fmtTime, SPEAKER_LABEL } from './format'

const size = 20
type Draft = Map<number, TranscriptEdit>
export function useCleanup(
  rows: SegmentRow[],
  people: NonNullable<SessionRow['participants']>,
  changes: Draft,
  update: (next: Draft) => void,
  locked: boolean,
) {
  const [before, setBefore] = useState('')
  const [after, setAfter] = useState('')
  const [items, show] = useState<Suggestion[]>([])
  const [picked, select] = useState(new Set<number>())
  const [page, move] = useState(0)
  const [undo, remember] = useState<Suggestion[]>([])
  const [notice, report] = useState('')
  function reset() {
    show([])
    select(new Set())
    move(0)
  }
  useLayoutEffect(() => {
    if (items.length) {
      reset()
      report('編集内容が変わりました。もう一度候補を確認してください。')
    }
  }, [changes, people, locked])
  function preview(terms: boolean) {
    if (locked) return
    reset()
    try {
      const source = rows.map((row) => {
        if (!row.id) throw new Error('missing row')
        return { ...row, ...changes.get(row.id) }
      })
      const list = suggestions(source, terms ? { before, after } : undefined)
      show(list)
      report(list.length ? `${list.length}件の候補があります。変更する発言を選んでください。` : '候補はありません。')
    } catch {
      report('用語の重なりや文字数、変更後の発言を確認してください。')
    }
  }
  function apply(reverse: boolean) {
    if (locked) return
    const next = new Map(changes)
    const selected = reverse ? undo : items.filter((_, i) => picked.has(i))
    if (!selected.length) return
    let changed = 0
    for (const item of selected) {
      const { row } = item
      const id = row.id
      if (!id) return
      const current = changes.get(id) ?? { id, participantId: row.participantId, editedText: row.editedText }
      if ((current.editedText ?? row.text) !== (reverse ? item.after : item.before)) {
        if (reverse) continue
        reset()
        report('編集内容が変わりました。もう一度候補を確認してください。')
        return
      }
      const text = reverse ? item.before : item.after
      next.set(id, { ...current, editedText: text === row.text ? undefined : text })
      changed++
    }
    update(next)
    remember(reverse ? [] : selected)
    reset()
    report(
      reverse
        ? `${changed}件を戻しました。手直しを残した発言は${selected.length - changed}件です。`
        : `${changed}件を編集中の発言に反映しました。保存はまだです。`,
    )
  }
  const controls = (
    <>
      <ion-list inset={true}>
        <ion-item-divider>文字起こしを整理</ion-item-divider>
        <ion-item button={true} disabled={locked} data-testid="cleanup-fillers" onClick={() => preview(false)}>
          「えーと」などの候補を探す
        </ion-item>
        <ion-item>
          <ion-input
            label="聞き間違えた用語"
            data-testid="cleanup-before"
            disabled={locked}
            value={before}
            onionInput={(e: Event) => {
              reset()
              report('')
              setBefore(evValue(e))
            }}
          />
        </ion-item>
        <ion-item>
          <ion-input
            label="正しい表記"
            data-testid="cleanup-after"
            disabled={locked}
            value={after}
            onionInput={(e: Event) => {
              reset()
              report('')
              setAfter(evValue(e))
            }}
          />
        </ion-item>
        <ion-item
          button={true}
          data-testid="cleanup-terms"
          disabled={locked || !before.trim() || !after.trim() || before === after}
          onClick={() => preview(true)}
        >
          用語の置換候補を探す
        </ion-item>
      </ion-list>
      <Hint>
        端末内で全発言を調べます。用語は各500文字以内で、単語の一部でも完全に一致した箇所をすべて置き換えます。
      </Hint>
      <div role="status" class="hint">
        {notice}
      </div>
      {!!items.length && (
        <ion-list inset={true}>
          {items.slice(page, page + size).map(({ turn, row, before, after, count }, offset) => {
            const i = page + offset
            return (
              <ion-item key={row.id}>
                <ion-checkbox
                  data-clean={i}
                  checked={picked.has(i)}
                  disabled={locked}
                  onionChange={(e: Event) => {
                    const next = new Set(picked)
                    if (evChecked(e)) next.add(i)
                    else next.delete(i)
                    select(next)
                  }}
                >
                  <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    発言{turn}
                    {'　'}
                    {fmtTime(row.at)}　
                    {participantLabel(people, row.participantId) ??
                      (row.speaker === 'unknown' ? '話者不明' : SPEAKER_LABEL[row.speaker])}
                    　{count}か所
                    <br />
                    変更前　{before}
                    <br />
                    変更後　{after}
                  </span>
                </ion-checkbox>
              </ion-item>
            )
          })}
          {items.length > size && (
            <ion-item>
              <ion-button slot="start" disabled={!page} onClick={() => move(page - size)}>
                前へ
              </ion-button>
              {page + 1}〜{Math.min(page + size, items.length)}件目
              <ion-button
                slot="end"
                data-testid="cleanup-next"
                disabled={page + size >= items.length}
                onClick={() => move(page + size)}
              >
                次へ
              </ion-button>
            </ion-item>
          )}
          <ion-item
            button={true}
            disabled={locked || !picked.size}
            data-testid="cleanup-apply"
            onClick={() => apply(false)}
          >
            選んだ{picked.size}件を下書きに反映
          </ion-item>
          <ion-item
            button={true}
            onClick={() => {
              reset()
              report('')
            }}
          >
            候補を閉じる
          </ion-item>
        </ion-list>
      )}
      {!!undo.length && (
        <ion-list inset={true}>
          <ion-item button={true} disabled={locked} data-testid="cleanup-undo" onClick={() => apply(true)}>
            直前の整理を取り消す
          </ion-item>
        </ion-list>
      )}
    </>
  )
  return { controls, pending: picked.size > 0 }
}
