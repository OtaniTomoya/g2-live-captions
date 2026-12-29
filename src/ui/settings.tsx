import { useEffect, useRef, useState } from 'preact/hooks'
import {
  activeLlm,
  activeStt,
  liveLanguages,
  llmForUse,
  recordChip,
  type Settings,
  SettingsSchema,
  unsafeModelLabel,
} from '../config'
import { DashboardCleanupError } from '../dashboard-storage'
import { type UsageRow, watchDailyUsage } from '../db'
import { abortable } from '../llm/client'
import { archiveOrigin, backupOrigin, caldavOrigin, dashboardSite, homeOrigin, WHITELIST } from '../providers'
import { searchCount, searchNames } from '../search'
import { REFUSAL } from '../status'
import { AgentsPage } from './agents'
import { AudioSettings } from './audio-archive'
import { BackupManager } from './backup-manager'
import { CalendarPage } from './calendar'
import { CheslyPage } from './chesly'
import { evChecked, evValue, Hint, invalid, Page, RecordChip } from './common'
import { DashboardSettings } from './dashboard-settings'
import { errorText, useController, useData, useEnv } from './env'
import { fmtEstimate, fmtTime } from './format'
import { BookmarkSettings, HindsightSettings } from './hindsight-settings'
import { HomeAssistantPage } from './home-assistant'
import { HubLink } from './hub'
import { MemoryImport } from './memory-import'
import { ModesPage } from './modes-ui'
import { PlaceSettings } from './place'
import { PresentationPage } from './presentation'
import { PricesPage } from './prices'
import { ProviderListPage } from './providers-ui'
import { RetentionPage } from './retention'
import { SearchPage } from './search'
import { SelfCheckPage } from './selfcheck'
import { SettingsSentence } from './settings-sentence'
import { ModelPage } from './speech-model'
import { CALDAV_REMOVAL, ONEDRIVE_REMOVAL, TODOIST_REMOVAL } from './store'
import { TessiePage } from './tessie'
import { TodoistPage } from './todoist'
import { VaultPage } from './vault'

/** 設定 tab (SPEC §11). */

function PrivacySwitch() {
  const env = useEnv()
  const { settings } = useData()
  const [saving, setSaving] = useState(false)
  async function change(e: Event) {
    const toggle = e.currentTarget as HTMLIonToggleElement
    const value = evChecked(e)
    const current = env.store.get()
    toggle.checked = current.settings.privateMode
    if (saving || value === current.settings.privateMode) return
    if (current.pendingMic) {
      env.overlays.toast(REFUSAL.micSaving, 'danger')
      return
    }
    const release = env.controller.holdStarts?.('privacy')
    if (!release) {
      env.overlays.toast(
        env.controller.getState().micCloseError
          ? 'ホームの「再試行」でマイクを閉じ直してから変更してください。'
          : env.translate?.getTranslateState().closeError
            ? '翻訳画面の「再試行」でマイクを閉じ直してから変更してください。'
            : '会話や翻訳などの処理を終了してから変更してください。',
        'danger',
      )
      return
    }
    setSaving(true)
    try {
      await env.store.update((s) => ({ ...s, privateMode: value, debugLog: value ? false : s.debugLog }))
      if (value) env.controller.clearLog()
    } catch (error) {
      if (error instanceof DashboardCleanupError) {
        if (env.store.active()) env.overlays.toast(error.message + 'プライベートモードはオフのままです。', 'danger')
        return
      }
      if (env.store.active())
        env.overlays.toast(
          '保存を確認できませんでした。現在はプライベートモードが' +
            (env.store.get().settings.privateMode ? 'オン' : 'オフ') +
            'のままです。再起動後に設定を確認してください。',
          'danger',
        )
    } finally {
      release()
      setSaving(false)
    }
  }
  return (
    <>
      <ion-list inset={true}>
        <ion-item>
          <ion-toggle data-field="privateMode" checked={settings.privateMode} disabled={saving} onionChange={change}>
            プライベートモード
          </ion-toggle>
        </ion-item>
      </ion-list>
      <Hint>
        {saving ? '保存設定を変更中です。' : ''}
        {backupOrigin() && 'オンにした後、保存先のバックアップは下の削除手続きで消してください。'}
        オンにすると、どのモードでも新しい会話は保存・復元できません。チャットの新しい履歴も保存しません。デバッグログを消去し、記録を停止します。音声認識やAIへの送信、利用回数と概算費用の記録は続きます。以前の会話と保存期間は変わりません。以前に保存した一時停止中の会話を再開するには、オフにしてアプリを開き直してください。
      </Hint>
    </>
  )
}

export function SettingsPage() {
  const env = useEnv()
  const { settings, modes } = useData()
  const llm = activeLlm(settings)
  const stt = activeStt(settings)
  const go = (page: preact.VNode) => () => env.nav.push(page)
  return (
    <Page title="設定" large={true}>
      <SettingsSentence />
      <ion-list inset={true}>
        <ion-item button={true} detail={true} onClick={go(<SelfCheckPage />)} data-testid="nav-selfcheck">
          <ion-icon slot="start" name="checkmark-circle" color="primary" />
          <ion-label>
            動作チェック
            <p>グラスからAIまで、つながっているかを確かめます</p>
          </ion-label>
        </ion-item>
      </ion-list>
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>接続</ion-label>
        </ion-list-header>
        <ion-item button={true} detail={true} onClick={go(<ProviderListPage kind="llm" />)} data-testid="nav-llm">
          <ion-icon slot="start" name="sparkles-outline" color="primary" />
          <ion-label>
            AI
            <p>
              {llm
                ? unsafeModelLabel(llm.label, settings) || unsafeModelLabel(llm.model, settings)
                  ? '設定を確認してください'
                  : `${llm.label}${llm.model ? `　${llm.model}` : ''}`
                : '未選択'}
            </p>
          </ion-label>
          {llm ? <RecordChip record={llm} kind="llm" /> : null}
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<ProviderListPage kind="stt" />)} data-testid="nav-stt">
          <ion-icon slot="start" name="mic-outline" color="primary" />
          <ion-label>
            音声認識
            <p>
              {settings.localSpeech
                ? '端末内'
                : stt
                  ? unsafeModelLabel(stt.label, settings)
                    ? '設定を確認してください'
                    : stt.label
                  : '未選択'}
              　既定のマイク: {settings.mic === 'glasses' ? 'グラス' : 'スマホ'}
            </p>
          </ion-label>
          {!settings.localSpeech && stt ? <RecordChip record={stt} kind="stt" /> : null}
        </ion-item>
        <ion-item button={true} detail={true} data-testid="nav-voice" onClick={go(<ModelPage voice />)}>
          <ion-label>
            声の登録<p>話者モデルとモードごとの登録</p>
          </ion-label>
        </ion-item>
        <ion-item button={true} detail={true} data-testid="nav-memory-import" onClick={go(<MemoryImport />)}>
          記憶を取り込む
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<PresentationPage />)} data-testid="nav-presentation">
          <ion-label>発表</ion-label>
          <ion-note slot="end">台本</ion-note>
        </ion-item>
        <ion-item button detail onClick={go(<AgentsPage />)} data-testid="nav-agents">
          <ion-label>エージェント接続</ion-label>
          <ion-note slot="end">{settings.agents.length}件</ion-note>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<CalendarPage tasks />)} data-testid="nav-googleTasks">
          <ion-label>Google Tasks</ion-label>
          <ion-note slot="end">{settings.googleTasks ? '連携情報あり' : '未連携'}</ion-note>
        </ion-item>
        <ion-item button detail onClick={go(<CheslyPage />)} data-testid="nav-chesly">
          <ion-label>受信箱（Chesly）</ion-label>
        </ion-item>
        <ion-item button detail onClick={go(<TessiePage />)} data-testid="nav-tessie">
          <ion-label>車両の状態（Tessie）</ion-label>
        </ion-item>
        {(homeOrigin() || settings.home) && (
          <ion-item button detail onClick={go(<HomeAssistantPage />)} data-testid="nav-ha">
            <ion-label>Home Assistant</ion-label>
          </ion-item>
        )}
        {(caldavOrigin() || settings.caldav) && (
          <ion-item button detail onClick={go(<TodoistPage caldav />)} data-testid="nav-caldav">
            <ion-label>CalDAV タスク</ion-label>
            <ion-note slot="end">{settings.caldav ? '連携情報あり' : '未連携'}</ion-note>
          </ion-item>
        )}
        <ion-item button detail onClick={go(<TodoistPage />)} data-testid="nav-todoist">
          <ion-label>Todoist</ion-label>
          <ion-note slot="end">{settings.todoist ? '連携情報あり' : '未連携'}</ion-note>
        </ion-item>
        <ion-item button detail onClick={go(<CalendarPage microsoft={true} />)} data-testid="nav-onedrive">
          <ion-label>OneDrive</ion-label>
          <ion-note slot="end">{settings.onedrive ? '連携情報あり' : '未連携'}</ion-note>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<CalendarPage drive={true} />)} data-testid="nav-drive">
          <ion-label>Google ドライブ</ion-label>
          <ion-note slot="end">{settings.drive ? '連携情報あり' : '未連携'}</ion-note>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<CalendarPage />)} data-testid="nav-calendar">
          <ion-label>Google カレンダー</ion-label>
          <ion-note slot="end">{settings.calendar ? '連携情報あり' : '未連携'}</ion-note>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<SearchPage />)} data-testid="nav-search">
          <ion-label>ウェブ検索</ion-label>
          <ion-note slot="end">{settings.search.enabled ? searchNames[settings.search.primary] : 'オフ'}</ion-note>
        </ion-item>
      </ion-list>
      <Hint>専用の翻訳モードでは、音声認識の言語設定にかかわらず常に「自動（多言語）」で認識します。</Hint>
      <ion-list inset={true}>
        <ion-item button={true} detail={true} onClick={go(<ModesPage />)} data-testid="nav-modes">
          <ion-label>モード</ion-label>
          <ion-note slot="end">{modes.length}個</ion-note>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<DisplayPage />)} data-testid="nav-display">
          <ion-label>グラス表示</ion-label>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<CapsPage />)} data-testid="nav-caps">
          <ion-label>費用上限</ion-label>
          <ion-note slot="end">1日{settings.caps.dailyCalls}回</ion-note>
        </ion-item>
      </ion-list>
      <ion-list inset={true}>
        <ion-item button={true} detail={true} onClick={go(<AppearancePage />)} data-testid="nav-appearance">
          <ion-label>外観</ion-label>
          <ion-note slot="end">{APPEARANCE_LABEL[settings.appearance]}</ion-note>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<DebugPage />)} data-testid="nav-debug">
          <ion-label>デバッグログ</ion-label>
          <ion-note slot="end">{settings.debugLog ? 'オン' : 'オフ'}</ion-note>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<AboutPage />)} data-testid="nav-about">
          <ion-label>このアプリについて</ion-label>
        </ion-item>
      </ion-list>
      <PrivacySwitch />
      <HindsightSettings />
      <BookmarkSettings service="raindrop" />
      <BookmarkSettings service="karakeep" />
      <BackupManager />
      <PlaceSettings />
      <ion-list inset={true}>
        <ion-item button={true} detail={true} onClick={go(<AudioSettings />)}>
          <ion-label>保存した音声</ion-label>
        </ion-item>
        {dashboardSite() && (
          <ion-item button={true} detail={true} onClick={go(<DashboardSettings />)} data-testid="nav-dashboard">
            <ion-label>ダッシュボード</ion-label>
          </ion-item>
        )}
        <ion-item button={true} detail={true} onClick={go(<VaultPage />)} data-testid="nav-vault">
          <ion-label>Obsidian 保管庫</ion-label>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<RetentionPage />)} data-testid="nav-retention">
          <ion-label>会話の保存期間</ion-label>
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<DataPage />)} data-testid="nav-data">
          <ion-label color="danger">データを削除</ion-label>
        </ion-item>
      </ion-list>
    </Page>
  )
}

/** Saves one settings change immediately; failures go to a toast. */
function useAutoSave() {
  const env = useEnv()
  return (fn: (s: Settings) => Settings) =>
    void env.store.update(fn).catch((e: unknown) => env.overlays.toast(errorText(e, env), 'danger'))
}

function WidthSegment({
  value,
  onChange,
  testid,
}: {
  value: string
  onChange: (v: 'narrow' | 'medium' | 'wide') => void
  testid: string
}) {
  return (
    <ion-segment
      value={value}
      data-testid={testid}
      onionChange={(e: Event) => {
        const v = evValue(e)
        if (v === 'narrow' || v === 'medium' || v === 'wide') onChange(v)
      }}
    >
      <ion-segment-button value="narrow">
        <ion-label>狭い</ion-label>
      </ion-segment-button>
      <ion-segment-button value="medium">
        <ion-label>中</ion-label>
      </ion-segment-button>
      <ion-segment-button value="wide">
        <ion-label>全幅</ion-label>
      </ion-segment-button>
    </ion-segment>
  )
}

const HOLD = [10, 20, 30, 60] as const

export function DisplayPage() {
  const env = useEnv()
  const { settings, pendingAI, pendingLens } = useData()
  const { live, selfCheck, aiLocked } = useController()
  const locked = !!aiLocked || !!live || !!(selfCheck && !selfCheck.done)
  const ai = live?.ai ?? settings.display
  const [savingLanguage, setSavingLanguage] = useState(false)
  const [savingStrip, setSavingStrip] = useState(false)
  const save = useAutoSave()
  const d = settings.display
  const setD = (patch: Partial<Settings['display']>) => save((s) => ({ ...s, display: { ...s.display, ...patch } }))
  return (
    <Page title="グラス表示" back={true}>
      <ion-list inset={true}>
        <HubLink />
        <ion-item>
          <ion-toggle
            data-field="lensOff"
            checked={settings.lensOff}
            disabled={!!pendingLens}
            onionChange={async (e: Event) => {
              const toggle = e.target as HTMLIonToggleElement
              const lensOff = evChecked(e)
              try {
                await env.store.saveLensOff(lensOff)
              } catch (err) {
                toggle.checked = env.store.get().settings.lensOff
                env.overlays.toast(errorText(err, env), 'danger')
              }
            }}
          >
            スマホから開始時にグラス表示をオフ
          </ion-toggle>
        </ion-item>
      </ion-list>
      <Hint>字幕のみを含め、スマホのマイクを使います。グラスから開始する場合と翻訳には影響しません。</Hint>
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>通常の会話</ion-label>
        </ion-list-header>
        <ion-item>
          <ion-toggle
            checked={d.transcriptStrip}
            data-field="transcriptStrip"
            disabled={savingStrip}
            onionChange={async (e: Event) => {
              const toggle = e.target as HTMLElement & { checked: boolean }
              const transcriptStrip = evChecked(e)
              setSavingStrip(true)
              try {
                await env.store.update((s) => ({ ...s, display: { ...s.display, transcriptStrip } }))
              } catch (err) {
                toggle.checked = env.store.get().settings.display.transcriptStrip
                env.overlays.toast(errorText(err, env), 'danger')
              } finally {
                setSavingStrip(false)
              }
            }}
          >
            <ion-label>
              文字起こし（グラス）<p>オフでもスマホに表示します。音声認識の利用料がかかる場合があります。</p>
            </ion-label>
          </ion-toggle>
        </ion-item>
        {(['showSupport', 'showMinutes'] as const).map((field) => (
          <ion-item key={field}>
            <ion-toggle
              data-field={field}
              checked={ai[field]}
              disabled={locked || !!pendingAI}
              onionChange={async (e: Event) => {
                const toggle = e.target as HTMLElement & { checked: boolean }
                const current = env.controller.getState()
                if (
                  current.aiLocked ||
                  current.live ||
                  (current.selfCheck && !current.selfCheck.done) ||
                  env.store.get().pendingAI ||
                  evChecked(e) === ai[field]
                ) {
                  toggle.checked = ai[field]
                  return
                }
                try {
                  await env.store.saveConversationAI(field, evChecked(e))
                } catch (err) {
                  toggle.checked = env.store.get().settings.display[field]
                  env.overlays.toast(errorText(err, env), 'danger')
                }
              }}
            >
              <ion-label class="ion-text-wrap">
                {field === 'showSupport' ? '会話サポート' : '議事録'}
                <p>
                  {field === 'showSupport'
                    ? 'ヒント・クイック操作・手動の要約'
                    : '会話中と終了時にAIが議事録を作成します。保存する会話の終了後は、全文を要約用AIに送り、要約と整理案を自動作成します。1日の利用回数を追加で使います。'}
                </p>
              </ion-label>
            </ion-toggle>
          </ion-item>
        ))}
      </ion-list>
      <Hint>
        {pendingAI
          ? '保存中です。'
          : locked
            ? '会話中のAI利用は開始時の設定で固定します。会話や動作チェックの終了後に変更できます。'
            : '会話サポートと議事録は、オフにするとスマホとグラスで非表示になり、その機能のAI送信も止まります。'}
      </Hint>
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>会話中の自動翻訳</ion-label>
        </ion-list-header>
        <ion-item>
          <ion-select
            label="日本語に訳す言語"
            interface="popover"
            data-field="liveLanguage"
            disabled={savingLanguage || (!ai.showSupport && d.liveLanguage === 'off')}
            value={d.liveLanguage}
            onionChange={async (e: Event) => {
              const el = e.currentTarget as HTMLIonSelectElement
              const value = evValue(e)
              if (!Object.hasOwn(liveLanguages, value)) return
              setSavingLanguage(true)
              try {
                await env.store.update((s) => ({
                  ...s,
                  display: { ...s.display, liveLanguage: value as keyof typeof liveLanguages },
                }))
              } catch (err) {
                el.value = env.store.get().settings.display.liveLanguage
                env.overlays.toast(errorText(err, env), 'danger')
              } finally {
                setSavingLanguage(false)
              }
            }}
          >
            {Object.entries(liveLanguages).map(([value, label]) => (
              <ion-select-option key={value} value={value}>
                {label}
              </ion-select-option>
            ))}
          </ion-select>
        </ion-item>
      </ion-list>
      <Hint>
        会話サポートがオンのとき、対象の発言を翻訳用AI（{llmForUse(settings, 'translate')?.label || '未設定'}
        ）に送ります。翻訳ごとに会話と1日のAI利用回数を使います。字幕のみでは動作しません。
      </Hint>
      <Hint>
        「設定 →
        音声認識」で使用中の接続先を開き、言語を「自動（多言語）」にしてください。対応言語はモデルによって異なります。外国語に固定すると、日本語を誤認識して翻訳料がかかることがあります。
        {settings.localSpeech
          ? '端末内で選んだ言語だけを認識します。'
          : activeStt(settings)?.languageMode === 'ja'
            ? '現在の言語は「日本語」です。'
            : ''}
        スマホの「対訳」に原文と訳を表示します。グラスの長押しで訳を隠しても翻訳と課金は続きます。
      </Hint>
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>ヒント</ion-label>
        </ion-list-header>
        <ion-item lines="none">
          <ion-label>ヒントの幅</ion-label>
        </ion-item>
        <ion-item>
          <WidthSegment value={d.cueWidth} testid="cue-width" onChange={(cueWidth) => setD({ cueWidth })} />
        </ion-item>
        <ion-item>
          <ion-select
            label="表示しておく時間"
            interface="popover"
            value={d.cueHoldSec}
            data-field="cueHoldSec"
            onionChange={(e: Event) => setD({ cueHoldSec: Number(evValue(e)) })}
          >
            {(HOLD.includes(d.cueHoldSec as (typeof HOLD)[number]) ? HOLD : [...HOLD, d.cueHoldSec]).map((n) => (
              <ion-select-option key={n} value={n}>
                {n}秒
              </ion-select-option>
            ))}
          </ion-select>
        </ion-item>
        <ion-item>
          <ion-toggle
            disabled={!ai.showSupport}
            checked={d.quietCues}
            data-field="quietCues"
            onionChange={(e: Event) => setD({ quietCues: evChecked(e) })}
          >
            <ion-label>
              控えめ表示で始める
              <p>ヒントはスマホと記録にだけ残し、グラスには出しません</p>
            </ion-label>
          </ion-toggle>
        </ion-item>
      </ion-list>
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>字幕</ion-label>
        </ion-list-header>
        <ion-item lines="none">
          <ion-label>字幕の幅</ion-label>
        </ion-item>
        <ion-item>
          <WidthSegment
            value={d.captionWidth}
            testid="caption-width"
            onChange={(captionWidth) => setD({ captionWidth })}
          />
        </ion-item>
        <ion-item>
          <ion-select
            label="字幕を消す"
            interface="popover"
            value={d.clearAfterQuietSec}
            data-field="clearAfterQuietSec"
            onionChange={(e: Event) => {
              const n = Number(evValue(e))
              if (n === 0 || n === 5 || n === 10 || n === 30) setD({ clearAfterQuietSec: n })
            }}
          >
            <ion-select-option value={0}>オフ</ion-select-option>
            <ion-select-option value={5}>5秒</ion-select-option>
            <ion-select-option value={10}>10秒</ion-select-option>
            <ion-select-option value={30}>30秒</ion-select-option>
          </ion-select>
        </ion-item>
        <ion-item>
          <ion-toggle
            checked={d.hideOwnWords}
            data-field="hideOwnWords"
            onionChange={(e: Event) => setD({ hideOwnWords: evChecked(e) })}
          >
            <ion-label>
              自分の発言を隠す
              <p>グラスに出さないだけで、記録には残ります</p>
            </ion-label>
          </ion-toggle>
        </ion-item>
      </ion-list>
      <Hint>
        「字幕を消す」は、話が止まってから指定の時間がたつと字幕を消します。次に話し始めると、また表示されます。
      </Hint>
    </Page>
  )
}

/** Bounds come from SettingsSchema (unwrap the field-level `.catch`). */
const CAPS_SHAPE = SettingsSchema.shape.caps.unwrap().shape
type CapKey = keyof Settings['caps']
const CAP_FIELDS: readonly { key: CapKey; label: string; unit: string }[] = [
  { key: 'sessionCalls', label: '1回のセッションのAI呼び出し', unit: '回' },
  { key: 'dailyCalls', label: '1日のAI呼び出し', unit: '回' },
  { key: 'cueMaxTokens', label: 'ヒント1件の最大トークン', unit: 'トークン' },
  { key: 'actionMaxTokens', label: 'クイック操作の最大トークン', unit: 'トークン' },
]

export function capError(key: CapKey, raw: string): string | undefined {
  const schema = CAPS_SHAPE[key].unwrap()
  const n = raw.trim() === '' ? Number.NaN : Number(raw)
  if (schema.safeParse(n).success) return undefined
  return `${schema.minValue ?? 1}〜${schema.maxValue ?? ''}の整数を入力してください`
}

export function CapsPage() {
  const env = useEnv()
  const { settings } = useData()
  const [vals, setVals] = useState<Record<CapKey, string>>(() => ({
    sessionCalls: String(settings.caps.sessionCalls),
    dailyCalls: String(settings.caps.dailyCalls),
    cueMaxTokens: String(settings.caps.cueMaxTokens),
    actionMaxTokens: String(settings.caps.actionMaxTokens),
  }))
  const [usage, setUsage] = useState<UsageRow | null | undefined>(undefined)
  const missing = usage === null ? '確認できません' : '…'
  useEffect(() => {
    const watch = watchDailyUsage(env.store.db, () => Date.now(), setUsage)
    const visible = () => {
      if (!document.hidden) watch.refreshIfNeeded()
    }
    document.addEventListener('visibilitychange', visible)
    return () => {
      document.removeEventListener('visibilitychange', visible)
      watch.dispose()
    }
  }, [env.store.db])
  const errors = Object.fromEntries(CAP_FIELDS.map((f) => [f.key, capError(f.key, vals[f.key])])) as Record<
    CapKey,
    string | undefined
  >
  const valid = CAP_FIELDS.every((f) => !errors[f.key])
  const dirty = CAP_FIELDS.some((f) => Number(vals[f.key]) !== settings.caps[f.key])

  const save = async () => {
    try {
      await env.store.update((s) => ({
        ...s,
        caps: {
          sessionCalls: Number(vals.sessionCalls),
          dailyCalls: Number(vals.dailyCalls),
          cueMaxTokens: Number(vals.cueMaxTokens),
          actionMaxTokens: Number(vals.actionMaxTokens),
        },
      }))
      env.overlays.toast('保存しました', 'success')
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    }
  }

  return (
    <Page
      title="費用上限"
      back={true}
      end={
        <ion-button strong={true} disabled={!valid || !dirty} onClick={save} data-testid="save-caps">
          保存
        </ion-button>
      }
    >
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>今日の利用</ion-label>
        </ion-list-header>
        <ion-item>
          <ion-label>AI呼び出し</ion-label>
          <ion-note slot="end" data-testid="usage-today">
            {usage ? `${usage.llmCalls} / ${settings.caps.dailyCalls}回` : missing}
          </ion-note>
        </ion-item>
        <ion-item>
          <ion-label>ウェブ検索</ion-label>
          <ion-note slot="end">
            {usage && searchCount(usage) !== null ? `${searchCount(usage)} / ${settings.search.daily}回` : missing}
          </ion-note>
        </ion-item>
        <ion-item>
          <ion-label>AI費用（概算）</ion-label>
          <ion-note slot="end">{usage ? fmtEstimate(usage, true) : missing}</ion-note>
        </ion-item>
      </ion-list>
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>上限</ion-label>
        </ion-list-header>
        {CAP_FIELDS.map((f) => (
          <ion-item key={f.key}>
            <ion-input
              label={`${f.label}（${f.unit}）`}
              labelPlacement="stacked"
              type="number"
              inputmode="numeric"
              value={vals[f.key]}
              ref={invalid(errors[f.key])}
              errorText={errors[f.key]}
              data-field={f.key}
              onionInput={(e: Event) => setVals((v) => ({ ...v, [f.key]: evValue(e) }))}
            />
          </ion-item>
        ))}
      </ion-list>
      <ion-list inset={true}>
        <ion-item button={true} detail={true} onClick={() => env.nav.push(<PricesPage />)} data-testid="nav-prices">
          <ion-label>AIの単価</ion-label>
        </ion-item>
      </ion-list>
      <Hint>
        AIの呼び出し回数が上限に達しても、音声認識は続きます。AI費用は単価と利用量が分かる分の概算です。音声認識は含みません。料金はAIと音声認識の各サービスで確認してください。
      </Hint>
    </Page>
  )
}

const APPEARANCE_LABEL = { light: 'ライト', dark: 'ダーク', auto: '自動' } as const

export function AppearancePage() {
  const { settings } = useData()
  const save = useAutoSave()
  return (
    <Page title="外観" back={true}>
      <ion-list inset={true}>
        <ion-radio-group
          value={settings.appearance}
          data-testid="appearance"
          onionChange={(e: Event) => {
            const v = evValue(e)
            if (v === 'light' || v === 'dark' || v === 'auto') save((s) => ({ ...s, appearance: v }))
          }}
        >
          {(['auto', 'light', 'dark'] as const).map((v) => (
            <ion-item key={v}>
              <ion-radio value={v} justify="space-between">
                {APPEARANCE_LABEL[v]}
              </ion-radio>
            </ion-item>
          ))}
        </ion-radio-group>
      </ion-list>
      <Hint>「自動」はスマホの設定に合わせて切り替わります。</Hint>
    </Page>
  )
}

export function DataPage() {
  const savedItems =
    '取り込んだ記録、発表用の台本、保存した要約とテンプレート、フォルダとその概要、やること（議事録から追加したものと自分で追加したもの）'
  const env = useEnv()
  const { live } = useController()
  const confirming = useRef(false)
  const del = async () => {
    if (confirming.current) return
    if (live) {
      env.overlays.toast('セッションを終了してから削除してください', 'danger')
      return
    }
    confirming.current = true
    try {
      const job = new AbortController()
      const off = env.nav.subscribe(() => job.abort())
      const pending = await abortable(
        env.store.db.recordingRemovals.count(),
        AbortSignal.any([job.signal, AbortSignal.timeout(3000)]),
      )
        .catch(() => undefined)
        .finally(off)
      if (job.signal.aborted || !env.store.active() || env.controller.getState().live || document.hidden) return
      const warning =
        pending === undefined
          ? '録音の削除待ち件数を確認できません。'
          : pending
            ? `録音の削除待ちが${pending}件あります。消去すると再試行できなくなります。`
            : ''
      const remote = archiveOrigin()
        ? 'クラウドの録音は残ります。必要なら「保存した音声」で先に保管先から削除してください。'
        : warning
          ? 'クラウドの録音は残ります。'
          : ''
      const ok = await env.overlays.confirm({
        header: 'すべてのデータを削除しますか',
        message: `${env.store.get().settings.caldav ? CALDAV_REMOVAL : ''}${env.store.get().settings.todoist ? TODOIST_REMOVAL : ''}${env.store.get().settings.googleTasks ? 'Google Tasksの許可の取消を試みます。Googleのタスクは残ります。' : ''}${env.store.get().settings.onedrive ? ONEDRIVE_REMOVAL : ''}${warning}${remote}${backupOrigin() ? `保存先のバックアップは残ります。必要なら「${env.store.get().settings.privateMode ? '保存先の削除手続き' : 'バックアップを管理'}」で先に削除してください。` : ''}会話、保存した音声、端末内のモデル、登録した声、議事録、${savedItems}、プロフィール、ノート、Obsidian 保管庫、資料、チャット履歴、翻訳、モード、設定、カレンダーの連携情報と予定、保存したキー、利用回数、動作チェックの結果とログが消えます。プライベートモードもオフになります。元に戻せません。台本転送サービスの原稿は削除されません。${env.store.get().settings.obsidian ? 'Obsidianのファイルは残ります。専用トークンはPCで失効させてください。' : ''}${env.store.get().settings.webdav ? 'WebDAVのファイルは残ります。専用パスワードはサーバーで失効させてください。' : ''}${env.store.get().settings.github ? 'GitHubのファイルと履歴は残ります。トークンはGitHubで失効させてください。' : ''}${env.store.get().settings.hindsight ? 'Hindsightに送信済みの内容は残ります。' : ''}${env.store.get().settings.audience ? '質問受付は停止しません。先に終了しない場合、開始から最長12時間は質問や名前を閲覧・投稿できます。' : ''}${env.store.get().settings.mail ? '通知メールの取消も試みます。通信失敗時などはメールが届く場合があります。停止には配信元を無効にしてください。' : ''}`,
        confirm: 'すべて削除',
        destructive: true,
      })
      if (ok) await env.deleteAll()
    } finally {
      confirming.current = false
    }
  }
  return (
    <Page title="データを削除" back={true}>
      <Hint>
        スマホ内のデータを削除します。{env.store.get().settings.caldav && CALDAV_REMOVAL}
        {env.store.get().settings.todoist && TODOIST_REMOVAL}
        {ONEDRIVE_REMOVAL}Google Tasks の許可が残る場合はGoogleアカウントで取り消してください。カレンダーやGoogle
        ドライブの連携中は、それぞれGoogleの許可の解除も試みます。解除できない場合はGoogleアカウントで許可を取り消してください。共有した文章や接続先に送ったデータは消せません。グラスの接続が切れていると、再接続まで前の表示が残ることがあります。
      </Hint>
      <ion-list inset={true}>
        <ion-item>
          <ion-label class="ion-text-wrap">会話の記録（文字起こし、ヒント、議事録、費用）</ion-label>
        </ion-item>
        <ion-item>
          <ion-label class="ion-text-wrap" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
            {savedItems}
          </ion-label>
        </ion-item>
        <ion-item>
          <ion-label class="ion-text-wrap">画面に残った翻訳、動作チェックの結果、デバッグログ</ion-label>
        </ion-item>
        <ion-item>
          <ion-label>AIの利用回数</ion-label>
        </ion-item>
        <ion-item>
          <ion-label>モード（自分で作ったモードと変更）</ion-label>
        </ion-item>
        <ion-item>
          <ion-label>設定と、保存したすべてのAPIキー</ion-label>
        </ion-item>
      </ion-list>
      <div class="ion-padding">
        <ion-button expand="block" color="danger" onClick={del} data-testid="delete-all">
          すべてのデータを削除
        </ion-button>
      </div>
    </Page>
  )
}

export function DebugPage() {
  const env = useEnv()
  const { settings } = useData()
  const { log } = useController()
  const save = useAutoSave()
  const lines = log.map((l) => `${fmtTime(l.at)} [${l.source}] ${errorText(new Error(l.text), env)}`)
  return (
    <Page title="デバッグログ" back={true}>
      <ion-list inset={true}>
        <ion-item>
          <ion-toggle
            disabled={settings.privateMode}
            checked={settings.debugLog}
            data-field="debugLog"
            onionChange={(e: Event) => save((s) => ({ ...s, debugLog: !s.privateMode && evChecked(e) }))}
          >
            <ion-label>
              ログを記録する
              <p>
                {settings.privateMode ? 'プライベートモード中は記録できません' : '不具合を調べるときだけオンにします'}
              </p>
            </ion-label>
          </ion-toggle>
        </ion-item>
      </ion-list>
      <Hint>キー、通信の中身、文字起こしは記録しません。</Hint>
      {lines.length === 0 ? (
        <div class="empty">ログはありません。</div>
      ) : (
        <>
          <ion-list inset={true} data-testid="log-lines">
            {lines.slice(-200).map((l, i) => (
              <ion-item key={`${i}-${l}`}>
                <ion-label class="ion-text-wrap mono-key" style={{ fontSize: '12px' }}>
                  {l}
                </ion-label>
              </ion-item>
            ))}
          </ion-list>
          <div class="ion-padding" style={{ display: 'flex', gap: '10px' }}>
            <ion-button
              style={{ flex: 1 }}
              fill="outline"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(lines.join('\n'))
                  env.overlays.toast('コピーしました', 'success')
                } catch (e) {
                  env.overlays.toast(errorText(e, env), 'danger')
                }
              }}
            >
              コピー
            </ion-button>
            <ion-button style={{ flex: 1 }} fill="outline" color="medium" onClick={() => env.controller.clearLog()}>
              消去
            </ion-button>
          </div>
        </>
      )}
    </Page>
  )
}

const GLYPHS: readonly [string, string][] = [
  ['・', 'タップ'],
  ['‥', 'ダブルタップ'],
  ['∧', '上にスクロール'],
  ['∨', '下にスクロール'],
]

export function AboutPage() {
  const env = useEnv()
  const { settings } = useData()
  const llm = activeLlm(settings)
  const stt = activeStt(settings)
  const ready =
    (llm && recordChip(llm, 'llm') === '接続済み' ? 1 : 0) +
    (settings.localSpeech || (stt && recordChip(stt, 'stt') === '接続済み') ? 1 : 0)
  return (
    <Page title="このアプリについて" back={true}>
      <ion-list inset={true}>
        <ion-item>
          <ion-label>バージョン</ion-label>
          <ion-note slot="end" data-testid="about-version">
            {env.version}
          </ion-note>
        </ion-item>
        <ion-item>
          <ion-label>接続済みのサービス</ion-label>
          <ion-note slot="end">{ready} / 2</ion-note>
        </ion-item>
      </ion-list>
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>グラスの記号</ion-label>
        </ion-list-header>
        {GLYPHS.map(([g, label]) => (
          <ion-item key={g}>
            <span slot="start" class="mono-key" style={{ fontSize: '20px', width: '24px', textAlign: 'center' }}>
              {g}
            </span>
            <ion-label>{label}</ion-label>
          </ion-item>
        ))}
      </ion-list>
      <ion-list inset={true}>
        <ion-list-header>
          <ion-label>使える接続先</ion-label>
        </ion-list-header>
        {WHITELIST.map((o) => (
          <ion-item key={o}>
            <ion-label class="mono-key" style={{ fontSize: '13px' }}>
              {o.replace(/^\w+:\/\//, '')}
              {o.startsWith('wss:') ? '（ストリーミング）' : ''}
            </ion-label>
          </ion-item>
        ))}
      </ion-list>
      <Hint>
        APIキーはこのスマホの中だけに保存され、入力した接続先以外には送られません。この一覧にない接続先を使うには、アプリを作り直す必要があります。
      </Hint>
    </Page>
  )
}
