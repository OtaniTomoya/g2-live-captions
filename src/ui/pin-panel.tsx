import { useState } from 'preact/hooks'
import { llmForUse, originOf, redact, type Settings } from '../config'
import { routeAgent } from '../cues/agent-route'
import { vaultRows } from '../vault'
import { pinPreview } from '../vault-pin'
import { Hint } from './common'
import type { LiveSession } from './controller'
import { useData, useEnv } from './env'
import { fmtDateTime } from './format'
import { useRecords } from './people'
import { useExport } from './use-export'

export function PinPanel({ live }: { live: LiveSession }) {
  const { settings, pendingAI } = useData()
  const { controller } = useEnv()
  if (!live.persisted || !live.ai.showSupport || settings.privateMode || live.presentation) return null
  if (live.vaultPinned)
    return (
      <>
        <Hint>この会話の自動ヒントに保管庫のノートを固定中です。</Hint>
        <ion-button onClick={() => controller.unpinNote?.(live.id)}>固定を解除</ion-button>
      </>
    )
  if (
    live.cueState === 'paused' ||
    live.cueState === 'off' ||
    !controller.pinNote ||
    live.phase !== 'live' ||
    pendingAI
  )
    return null
  const host = originOf(llmForUse(settings, 'cues')?.endpoint.baseUrl ?? '')
  if (!host || routeAgent(settings, live.mode, 'cueAgent'))
    return <Hint>ノートの固定には、エージェントを使わずに自動ヒントのAIを設定してください。</Hint>
  return <ChoosePin settings={settings} host={host} id={live.id} />
}
function ChoosePin({ settings, host, id }: { settings: Settings; host: string; id: string }) {
  const [opened, set] = useState<Settings>()
  return opened === settings ? (
    <Picker settings={settings} host={host} id={id} close={() => set(undefined)} />
  ) : (
    <ion-button fill="outline" onClick={() => set(settings)}>
      保管庫からヒント用のノートを選ぶ
    </ion-button>
  )
}
function Picker({ settings, host, id, close }: { settings: Settings; host: string; id: string; close: () => void }) {
  const { store, overlays, controller } = useEnv()
  const { active, lock, anchor, signal } = useExport(settings, close, () => {})
  const { notice, value } = useRecords(() => vaultRows(store.db, { settings, active }), undefined, true)
  const [chosen, select] = useState<string>()
  const [busy, wait] = useState(false)
  const row = value?.find((r) => r.id === chosen)
  const preview = row && pinPreview(row, settings)
  async function pin() {
    if (!row || !preview || busy || !active()) return
    wait(true)
    try {
      if (
        !(await overlays.confirm({
          signal,
          header: 'この会話のヒントに固定しますか',
          message:
            '表示した抜粋を自動ヒントのために ' +
            redact(host, settings) +
            ' に繰り返し送信することがあります。回答に内容が含まれ、会話に保存される場合があります。送信済みの内容は取り消せません。',
          confirm: '固定する',
        })) ||
        !active()
      )
        return
      if (!(await controller.pinNote?.(id, row, settings, active))) throw Error()
    } catch {
      if (active()) overlays.toast('固定できませんでした。ノートとAIの設定を確認してください。', 'danger')
    } finally {
      if (active()) wait(false)
    }
  }
  return (
    <div ref={anchor}>
      {notice}
      {value?.length === 0 && <Hint>保管庫にノートがありません。</Hint>}
      {row ? (
        <>
          {preview ? (
            <>
              <Hint>自動ヒントの送信先　{redact(host, settings)}</Hint>
              <Hint>
                {row.source === 'markdown' && '取込 ' + row.position + '　'}
                {fmtDateTime(row.created)}
                {row.incomplete && '　一部の音声が抜けています。'}
                {preview.truncated && '　冒頭の抜粋です。'}
              </Hint>
              <div class="hint" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                {preview.text}
              </div>
              <Hint>
                ヒントの停止、会話の一時停止・終了、設定の変更、背景への移動、ノートの削除で固定が解除されます。
              </Hint>
              <ion-button disabled={busy} onClick={() => void pin()}>
                固定内容を確認
              </ion-button>
            </>
          ) : (
            <Hint>認証情報や表示できない文字を確認してください。このノートは固定できません。</Hint>
          )}
          <ion-button disabled={busy} fill="clear" onClick={() => select(undefined)}>
            選び直す
          </ion-button>
        </>
      ) : (
        <ion-list inset={true}>
          {value?.map((entry, index) => (
            <ion-item button={true} key={entry.id} data-testid="pin-choice" onClick={() => select(entry.id)}>
              <ion-label>
                {index + 1}　{entry.source === 'markdown' && '取込 ' + entry.position + '　'}
                {fmtDateTime(entry.created)}
              </ion-label>
            </ion-item>
          ))}
        </ion-list>
      )}
      <ion-button fill="clear" onClick={lock}>
        選択を閉じる
      </ion-button>
    </div>
  )
}
