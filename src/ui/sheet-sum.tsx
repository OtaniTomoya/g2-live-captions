import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { calculate, type Reply } from '../sheet-sum-job'
import { evValue, Hint } from './common'

const errors = {
  range: '範囲は B2:B10 のように左上から右下の順に半角で入力してください。',
  number: '読み取れない数値があります。桁区切りや単位、桁数を確認してください。',
  empty: '範囲に合計できる数値がありません。',
  formula: '範囲に数式やエラーがあります。対象から外してください。',
  format: '表を読み取れません。ファイルの形式や列数を確認してください。',
  timeout: '集計が時間内に終わりませんでした。小さな表で試してください。',
  failure: '集計できませんでした。資料を開き直してお試しください。',
}
function names(body: string) {
  try {
    const result: string[] = []
    for (const line of body.split('\n')) {
      if (!line.startsWith('シート\t')) continue
      const name: unknown = JSON.parse(line.slice(4))
      if (typeof name !== 'string' || !name || result.includes(name)) return []
      result.push(name)
    }
    return result
  } catch {
    return []
  }
}
type Props = { body: string; title: string; excel: boolean; signal: AbortSignal }
export function SheetSum(props: Props) {
  const [open, setOpen] = useState(false)
  if (!open)
    return (
      <ion-item button={true} data-testid="sum-open" onClick={() => setOpen(true)}>
        {props.excel ? 'セルの範囲を合計' : 'CSVとして範囲を合計'}
      </ion-item>
    )
  return <SumForm {...props} />
}
function SumForm({ body, title, excel, signal }: Props) {
  const sheets = useMemo(() => (excel ? names(body) : []), [excel, body])
  const [sheet, select] = useState(sheets[0])
  const [range, edit] = useState('')
  const [result, show] = useState<Reply>()
  const [busy, setBusy] = useState(false)
  const current = useRef<AbortController | null>(null)
  function cancel() {
    current.current?.abort()
    current.current = null
    setBusy(false)
    show(undefined)
  }
  useLayoutEffect(() => {
    cancel()
    select(sheets[0])
    return () => current.current?.abort()
  }, [sheets, signal, body])
  async function run() {
    if (signal.aborted || current.current) return
    const job = new AbortController()
    current.current = job
    show(undefined)
    setBusy(true)
    const active = job.signal
    const stop = () => job.abort()
    signal.addEventListener('abort', stop, { once: true })
    try {
      const reply = await calculate({ body, range, ...(sheet !== undefined && { sheet }) }, active)
      if (!active.aborted) show(reply)
    } catch {
      if (!active.aborted) show('failure')
    } finally {
      signal.removeEventListener('abort', stop)
      if (current.current === job) {
        current.current = null
        setBusy(false)
      }
    }
  }
  const sheetLabel = (s: string) => `${sheets.indexOf(s) + 1}　${s}`
  if (excel && !sheet) return <Hint>{errors.format}</Hint>
  return (
    <>
      <Hint>
        {excel
          ? '取り込んだ数値を合計します。日付は通し番号、割合は小数になる場合があります。非表示などで取り込まなかったセルは含みません。'
          : 'カンマ区切りで読み取ります。見出しや空の行も数え、左上を A1 とします。'}{' '}
        端末内で計算します。
      </Hint>
      {excel && (
        <ion-item>
          <ion-select
            label="シート（取り込み順）"
            labelPlacement="stacked"
            data-testid="sum-sheet"
            cancelText="キャンセル"
            okText="決定"
            value={sheet}
            onionChange={(e: Event) => {
              cancel()
              select(evValue(e))
            }}
          >
            {sheets.map((s) => (
              <ion-select-option key={s} value={s}>
                {sheetLabel(s)}
              </ion-select-option>
            ))}
          </ion-select>
        </ion-item>
      )}
      <ion-item>
        <ion-input
          label="合計する範囲"
          labelPlacement="stacked"
          placeholder="B2:B10"
          data-testid="sum-range"
          value={range}
          onionInput={(e: Event) => {
            cancel()
            edit(evValue(e))
          }}
        />
      </ion-item>
      <ion-button
        expand="block"
        data-testid="sum-run"
        disabled={!range.trim()}
        onClick={() => (busy ? cancel() : void run())}
      >
        {busy ? '集計を中止' : '合計する'}
      </ion-button>
      {typeof result === 'string' ? (
        <ion-item>
          <ion-label class="ion-text-wrap" data-testid="sum-error" role="alert">
            {errors[result]}
          </ion-label>
        </ion-item>
      ) : (
        result && (
          <ion-item>
            <ion-label
              class="ion-text-wrap"
              style={{ overflowWrap: 'anywhere', minWidth: 0 }}
              role="status"
              data-testid="sum-result"
            >
              <strong>合計 {result.total}</strong>
              <div>
                {title}　{sheet ? sheetLabel(sheet) : 'CSV'}　{range.trim().toUpperCase()}
              </div>
              <div>
                数値 {result.count}件　数値以外 {result.ignored}件を除外
              </div>
            </ion-label>
          </ion-item>
        )
      )}
    </>
  )
}
