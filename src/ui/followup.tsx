import { useMemo, useState } from 'preact/hooks'
import { llmForUse, validateLlmRecord } from '../config'
import type { SegmentRow } from '../db'
import { type Followup, mailDraft, type SavedSource } from '../followup'
import { planRecap } from '../recap'
import { evValue, Hint } from './common'
import type { LiveSession } from './controller'
import { useData, useEnv } from './env'
import { currentExport, publishExport, useExportRecovery } from './export-job'
import { fmtDateTime } from './format'
import { useOperation } from './recap'

export function DraftPanel({
  live,
  saved,
  segments,
}: {
  live?: LiveSession
  saved?: SavedSource
  segments?: SegmentRow[]
}) {
  const op = useOperation()
  const { settings, pendingAI } = useData()
  const { controller } = op.env
  const [generated, set] = useState<Followup>()
  const provider = llmForUse(settings, 'actions')
  const state = live?.followup
  const draft = state?.draft ?? generated
  const count = useMemo(() => {
    if (!segments) return 2
    try {
      return planRecap(segments).calls
    } catch {
      return 0
    }
  }, [segments])
  const busy = state?.busy || op.busy
  const ready = !!provider && !validateLlmRecord(provider).length && !pendingAI
  const enabled = live ? controller.liveDraft : controller.makeDraft
  if (!enabled || !settings.display.showSupport) return null
  function start(e: Event) {
    if (!ready || busy) return
    if (live) {
      void controller.liveDraft?.(!!draft)
      return
    }
    if (!saved) return
    const source = saved
    void op.run(e, async (signal, active) => {
      const result = await controller.makeDraft!(source, signal, (spent, total) =>
        op.report('下書きを作成中です。AIの利用回数 ' + spent + ' / ' + total + '回'),
      )
      if (result.draft && active()) set(result.draft)
      op.report(result.message + '　今回の利用回数 ' + result.spent + '回')
    })
  }
  return (
    <ion-list inset={true} data-testid="draft-panel">
      <ion-list-header>
        <ion-label>フォローアップの下書き</ion-label>
      </ion-list-header>
      <Hint>
        {live
          ? '直近の確定した発言から仮の文面を作ります。タブ発言があるときは、その後のマイク発言だけを使います。スマホから作成中は画面を開いたままにしてください。会話を終了すると消えます。'
          : 'この会話の訂正を反映した発言から作ります。画面を閉じると消えます。'}
      </Hint>
      <Hint>
        {pendingAI
          ? 'AI設定を保存中です。'
          : !ready
            ? 'クイック操作用のAIとキーを設定してください。'
            : (provider?.label || '既定のAI') + '　' + provider?.model + '　AIの利用回数 最大' + count + '回'}
      </Hint>
      <ion-button
        fill="clear"
        data-testid="create-draft"
        disabled={!ready || busy || !count || (!!live && live.phase !== 'live')}
        onClick={start}
      >
        {draft ? '作り直す' : '下書きを作成'}
      </ion-button>
      {live && state?.busy && (
        <ion-button fill="clear" onClick={() => controller.cancelLiveDraft?.()}>
          中止
        </ion-button>
      )}
      {live ? (
        <div class="hint" role="status">
          {state?.previous && (
            <div>
              {state.previous.message}　前回の利用回数 {state.previous.spent}回
            </div>
          )}
          {state && state.message + '　今回の利用回数 ' + state.spent + '回'}
        </div>
      ) : (
        op.status
      )}
      {draft && <DraftEditor key={draft.id} draft={draft} live={!!live} busy={!!busy} />}
    </ion-list>
  )
}

function DraftEditor({ draft, live, busy }: { draft: Followup; live: boolean; busy: boolean }) {
  const env = useEnv()
  const { recovery, exporting } = useExportRecovery()
  const [edit, set] = useState<{ draft: Followup; text: string }>()
  const text = edit?.draft === draft ? edit.text : draft.body
  const [notice, report] = useState('')
  const valid = !!text.trim()
  const mail = mailDraft(text)
  async function copy(e: Event) {
    if (currentExport() || !valid || busy) return
    const page = (e.currentTarget as HTMLElement).closest('.ion-page')
    const token = Symbol()
    publishExport({ token, phase: 'copy' })
    report('')
    let message = 'コピーしました。'
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      message = 'コピーできませんでした。本文を選択してコピーしてください。'
    } finally {
      if (currentExport()?.token === token) {
        publishExport(null)
        if (env.store.active() && page?.isConnected && !page.closest('[hidden],.ion-page-hidden,.tab-hidden'))
          report(message)
      }
    }
  }
  function open() {
    if (currentExport() || !mail || busy || live) return
    const release = env.controller.holdStarts?.('handoff')
    if (!release) {
      report('会話やAIの処理などが終わってから開いてください。')
      return
    }
    try {
      window.location.assign(mail)
      report('メールが開かない場合は本文をコピーしてください。')
    } catch {
      report('メールを開けませんでした。本文をコピーしてください。')
    } finally {
      release()
    }
  }
  return (
    <>
      <Hint>
        {live ? '仮の下書き（以降の発言は含みません）' : '対象の発言'}　{fmtDateTime(draft.from)}〜
        {fmtDateTime(draft.through)}
      </Hint>
      <ion-item>
        <ion-textarea
          data-testid="draft-body"
          label="本文"
          labelPlacement="stacked"
          autoGrow={true}
          rows={5}
          value={text}
          disabled={busy || exporting}
          onionInput={(e: Event) => {
            if (live) env.controller.editLiveDraft?.(draft.id, evValue(e))
            else set({ draft, text: evValue(e) })
            report('')
          }}
        />
      </ion-item>
      <Hint>送信前に内容を確認してください。作り直すと編集した本文が置き換わります。</Hint>
      <ion-button data-testid="copy-draft" fill="clear" disabled={!valid || busy || exporting} onClick={copy}>
        コピー
      </ion-button>
      {!live && (
        <>
          <ion-button data-testid="mail-draft" fill="clear" disabled={!mail || exporting || busy} onClick={open}>
            メールで開く
          </ion-button>
          <Hint>
            {valid && !mail
              ? '本文が長いか使えない文字が含まれます。コピーをご利用ください。'
              : '宛先は空欄です。メールアプリに下書きが残る場合があります。移動するとこの画面の編集が消えることがあります。'}
          </Hint>
        </>
      )}
      {live && <Hint>会話中はコピーできます。メールで開くには保存後の会話から下書きを作成してください。</Hint>}
      {live && recovery}
      <div class="hint" role="status">
        {notice}
      </div>
      <Hint>作成時の根拠（本文の手直しは未確認）</Hint>
      {draft.sources.map((s) => (
        <Hint>
          {s.line}件目　{fmtDateTime(s.at)}　「{s.quote}」
        </Hint>
      ))}
    </>
  )
}
