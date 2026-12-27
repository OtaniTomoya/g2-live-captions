import { useState } from 'preact/hooks'
import { calendarGeneration } from '../agenda'
import { hubTools, type Settings } from '../config'
import { toolLabels } from '../glasses/strings'
import { evChecked, evValue, Hint, Page } from './common'
import { errorText, useData, useEnv } from './env'

import { WeatherPage } from './weather'

type Options = Settings['hub']
export function HubLink() {
  const env = useEnv()
  return (
    <ion-item button={true} detail={true} data-testid="hub-link" onClick={() => env.nav.push(<HubSettings />)}>
      <ion-label>グラスの待機画面とツール</ion-label>
    </ion-item>
  )
}
const styles = { modes: 'モード選択', text: '文字と時計', cards: 'カードと時計', plain: '一覧のみ' }
export function HubSettings() {
  const env = useEnv()
  const settings = useData().settings
  const offered = (id: string) => id !== 'calendar' || !!calendarGeneration(settings)
  const h: Options = settings.hub.tools.some(offered)
    ? settings.hub
    : { ...settings.hub, tools: [...settings.hub.tools, 'record'] }
  const only = h.tools.filter(offered).length === 1
  const [saving, setSaving] = useState(false)
  async function change(patch: Partial<Options>) {
    if (saving) return
    setSaving(true)
    try {
      await env.store.update((s) => ({ ...s, hub: { ...s.hub, ...patch } }))
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    } finally {
      setSaving(false)
    }
  }
  return (
    <Page title="グラスの待機画面" back={true}>
      <ion-list inset={true}>
        <ion-item>
          <ion-select
            label="待機画面"
            interface="popover"
            value={h.style}
            disabled={saving}
            data-testid="hub-style"
            onionChange={(e: Event) => {
              const value = evValue(e)
              ;(e.target as HTMLIonSelectElement).value = h.style
              if (value === 'modes' || value === 'text' || value === 'cards' || value === 'plain')
                void change({ style: value })
            }}
          >
            {Object.entries(styles).map(([id, label]) => (
              <ion-select-option key={id} value={id}>
                {label}
              </ion-select-option>
            ))}
          </ion-select>
        </ion-item>
        {h.style !== 'modes' &&
          (['blank', 'hour12', 'dayFirst', 'briefs'] as const).map((field) =>
            field !== 'blank' && h.style === 'plain' ? null : (
              <ion-item key={field}>
                <ion-toggle
                  checked={h[field]}
                  disabled={saving}
                  data-testid={'hub-' + field}
                  onionChange={(e: Event) => {
                    const value = evChecked(e)
                    ;(e.target as HTMLIonToggleElement).checked = h[field]
                    void change({ [field]: value })
                  }}
                >
                  {field === 'briefs'
                    ? '今日・会議前・会話後の案内'
                    : field === 'blank'
                      ? '一覧で30秒後に消灯'
                      : field === 'hour12'
                        ? '12時間表示'
                        : '日・月の順に表示'}
                </ion-toggle>
              </ion-item>
            ),
          )}
        <ion-item button={true} detail={true} data-testid="weather-link" onClick={() => env.nav.push(<WeatherPage />)}>
          <ion-label>天気と地域</ion-label>
        </ion-item>
      </ion-list>
      {h.style === 'modes' ? (
        <Hint>グラスから会話のモードを直接選びます。ツールを並べるには別の待機画面を選んでください。</Hint>
      ) : (
        <>
          <Hint>
            質問とターミナルの音声入力では、外部認識を使うと周囲の声も音声認識サービスに送ります。「常に端末内で音声認識」をオンにすると、音声は外部に送りません。どちらでも送信を確定した本文は選んだAIやエージェントに届きます。
          </Hint>
          <Hint>
            質問の送信先がクイック操作用AIのとき、「質問（音声）」はグラスのマイクで最大20秒間、周囲の声も認識します。話者を判別できない場合があります。「使い方
            字幕の幅」のように「使い方」で始めると、音声認識後に端末内で操作手順を表示します。その他の質問は確認後にタップするとクイック操作用AIに質問を送ります。どちらも料金がかかる場合があります。使い方の質問を除き、プライベートモード以外では、確認の最後で下にスワイプすると端末の記憶を更新できます。
          </Hint>
          <Hint>
            「質問（文字）」はマイクを使いません。英字を上（A〜I）、タップ（J〜R）、下（S〜Z）で入力し、長押しで候補を進め、離して選びます。単語の間で長押しすると、句読点、一文字ずつの入力、内容確認を選べます。2回タップで一つ戻ります。確認後に送信するとAIの料金がかかる場合があります。
          </Hint>
          <Hint>
            ターミナルとエージェント宛の質問は、タップで録音を止めるまで周囲の声も認識します。無音でも最長5分続き、2000文字を超えると送信できません。ターミナルは既定のエージェントに指示を送ります。タップで音声、下で文字を選び、送信前に接続番号と指示を確認します。操作が実行され、料金がかかる場合があります。閉じても接続先の操作は取り消せません。
          </Hint>
          <Hint>英単語はdavid47kのtop-english-wordlists（CC BY 3.0）から小文字の英単語を抽出しました。</Hint>
          <Hint>
            上下で選び、タップで開きます。「発表（台本）」は録音せずに保存済みの台本を表示します。消灯後の最初の操作では表示だけが戻ります。
          </Hint>
          {h.briefs && h.style !== 'plain' && (
            <Hint>
              案内が出ている間はタップで閉じます。上下で閉じて移動できます。「予定」を表示すると会議の10分前から件名がグラスに出ます。プライベートモードでは案内を出しません。
            </Hint>
          )}
          <ion-list inset={true}>
            <ion-list-header>
              <ion-label>ツールと順番</ion-label>
            </ion-list-header>
            {[...h.tools, ...hubTools.filter((t) => !h.tools.includes(t))].map((id, i) => {
              if (!offered(id)) return null
              const enabled = h.tools.includes(id)
              const above = h.tools.slice(0, i).filter(offered).at(-1)
              const previous = above ? h.tools.indexOf(above) : -1
              return (
                <ion-item key={id}>
                  <ion-toggle
                    disabled={saving || (enabled && only)}
                    checked={enabled}
                    data-testid={'hub-tool-' + id}
                    onionChange={(e: Event) => {
                      const on = evChecked(e)
                      ;(e.target as HTMLIonToggleElement).checked = enabled
                      if (on === enabled || (!on && only)) return
                      void change({ tools: on ? [...h.tools, id] : h.tools.filter((t) => t !== id) })
                    }}
                  >
                    {toolLabels[id]}
                  </ion-toggle>
                  {enabled && (
                    <ion-button
                      slot="end"
                      fill="clear"
                      aria-label={toolLabels[id] + 'を上へ'}
                      disabled={saving || previous < 0}
                      data-testid={'hub-up-' + id}
                      onClick={() => {
                        if (previous < 0) return
                        const tools = [...h.tools]
                        tools.splice(i, 1)
                        tools.splice(previous, 0, id)
                        void change({ tools })
                      }}
                    >
                      上へ
                    </ion-button>
                  )}
                </ion-item>
              )
            })}
          </ion-list>
          <Hint>
            少なくとも1つ選んでください。「会話を選ぶ」からはモード選択に進みます。「字幕のみ」と「翻訳」はタップですぐにマイクを使います。
          </Hint>
        </>
      )}
    </Page>
  )
}
