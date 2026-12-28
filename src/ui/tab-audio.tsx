import { useState } from 'preact/hooks'
import { pairingCode } from '../browser-protocol'
import { llmForUse, originOf, recognition, speechIssues } from '../config'
import { BROWSER_AUDIO, BROWSER_EMAIL, browserSocketUrl } from '../providers'
import { evChecked, evValue, Hint, WarnCard } from './common'
import type { LiveSession } from './controller'
import { useData, useEnv } from './env'

export function TabAudio({ live }: { live: LiveSession }) {
  const { controller } = useEnv()
  const { settings } = useData()
  const [code, edit] = useState('')
  const [message, report] = useState('')
  const [save, retain] = useState(false)
  const [translate, allow] = useState(false)
  const endpoint = browserSocketUrl()
  if (!BROWSER_AUDIO || !endpoint || live.presentation || live.phase !== 'live') return null
  const record = recognition(settings)
  const tab = live.browserTab,
    stage = tab?.stage
  const target = live.translating && llmForUse(settings, 'translate')
  function start(mail: boolean) {
    const value = mail ? null : pairingCode.safeParse(code.trim().toUpperCase()).data
    if (value === undefined) return report('拡張に表示された英数字6文字を入力してください。')
    edit('')
    retain(false)
    allow(false)
    report(
      controller.joinBrowserTab?.(live.id, settings, value)
        ? ''
        : 'マイクと音声認識が動作しているか確認し、もう一度接続してください。',
    )
  }
  return (
    <ion-list inset={true}>
      <ion-list-header>
        <ion-label>PCのタブ音声</ion-label>
      </ion-list-header>
      {!record || 'local' in record || speechIssues(record).length ? (
        <Hint>設定済みのクラウド音声認識で会話中に使えます。</Hint>
      ) : (
        <>
          <Hint>
            中継先　{new URL(endpoint).hostname}。タブの音声を {originOf(record.endpoint.baseUrl)}{' '}
            に送り、マイクとは別に料金がかかる場合があります。全員の同意を得てください。タブの音声は録音に残しません。
          </Hint>
          {live.persisted ? (
            <Hint>
              タブの発言は履歴に保存され、後で質問や要約のためAIに送られる場合があります。残したくない場合は「保存しない」会話で接続してください。
            </Hint>
          ) : (
            <Hint>この会話の発言は履歴に残りません。</Hint>
          )}
          {!tab?.connected ? (
            <>
              <ion-item>
                <ion-input
                  label="接続コード"
                  labelPlacement="stacked"
                  autocomplete="off"
                  autocorrect="off"
                  spellcheck={false}
                  value={code}
                  onionInput={(e: Event) => edit(evValue(e))}
                />
              </ion-item>
              <ion-button onClick={() => start(false)}>タブに接続</ion-button>
              {BROWSER_EMAIL && (
                <ion-button fill="outline" onClick={() => start(true)}>
                  メールで接続
                </ion-button>
              )}
              {tab?.notice && <Hint>{tab.notice}</Hint>}
            </>
          ) : (
            <>
              {stage?.kind === 'mailPair' ? (
                <Hint>PCで確認メールを送ってください。</Hint>
              ) : stage?.kind === 'mailSent' ? (
                <Hint>5分以内にPCでメールのリンクを開いてください。</Hint>
              ) : stage?.kind === 'verify' ? (
                <>
                  <Hint>PCの照合番号と全32桁を見比べてください。一致しない場合は停止してください。</Hint>
                  <p>{stage.compare.match(/.{4}/g)?.join(' ')}</p>
                  {live.persisted && (
                    <ion-item>
                      <ion-checkbox checked={save} onionChange={(e: Event) => retain(evChecked(e))}>
                        タブの発言を履歴に保存する
                      </ion-checkbox>
                    </ion-item>
                  )}
                  {target && (
                    <ion-item>
                      <ion-checkbox checked={translate} onionChange={(e: Event) => allow(evChecked(e))}>
                        今回のタブの発言を {originOf(target.endpoint.baseUrl)} に送り翻訳する（追加料金の可能性あり）
                      </ion-checkbox>
                    </ion-item>
                  )}
                  <ion-button
                    disabled={live.persisted && !save}
                    onClick={() =>
                      controller.approveTab?.(live.id, stage.compare, live.persisted && save, !!target && translate)
                    }
                  >
                    一致を確認して音声認識を許可
                  </ion-button>
                </>
              ) : stage?.kind === 'waiting' ? (
                <Hint>PCの承認を待っています。</Hint>
              ) : (
                <Hint>
                  {stage?.kind === 'ready' && tab.notice === '接続中'
                    ? '接続しました。PCでタブ音声の共有を開始してください。'
                    : tab.notice}
                </Hint>
              )}
              {tab.translating && <Hint>タブ翻訳を許可済み</Hint>}
            </>
          )}
          {message && <WarnCard>{message}</WarnCard>}
        </>
      )}
      {tab?.connected && (
        <ion-button fill="outline" onClick={() => controller.stopTab?.(live.id)}>
          タブ接続を停止
        </ion-button>
      )}
      {tab?.loss && <WarnCard>タブの音声に欠落の可能性があります。</WarnCard>}
    </ion-list>
  )
}
