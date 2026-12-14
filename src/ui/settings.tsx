import { useEffect, useState } from 'preact/hooks'
import { activeLlm, activeStt, recordChip, type Settings, SettingsSchema } from '../config'
import { type UsageRow, watchDailyUsage } from '../db'
import { WHITELIST } from '../providers'
import { evChecked, evValue, Hint, invalid, Page, RecordChip } from './common'
import { errorText, useController, useData, useEnv } from './env'
import { fmtCost, fmtTime } from './format'
import { ModesPage } from './modes-ui'
import { openOnboarding } from './onboarding'
import { ProviderListPage } from './providers-ui'
import { SelfCheckPage } from './selfcheck'

/** 設定 tab (SPEC §11). */

export function SettingsPage() {
  const env = useEnv()
  const { settings, modes } = useData()
  const llm = activeLlm(settings)
  const stt = activeStt(settings)
  const go = (page: preact.VNode) => () => env.nav.push(page)
  return (
    <Page title="設定" large={true}>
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
            <p>{llm ? `${llm.label}${llm.model ? `　${llm.model}` : ''}` : '未選択'}</p>
          </ion-label>
          {llm ? <RecordChip record={llm} kind="llm" /> : null}
        </ion-item>
        <ion-item button={true} detail={true} onClick={go(<ProviderListPage kind="stt" />)} data-testid="nav-stt">
          <ion-icon slot="start" name="mic-outline" color="primary" />
          <ion-label>
            音声認識
            <p>
              {stt ? stt.label : '未選択'}　マイク: {settings.mic === 'glasses' ? 'グラス' : 'スマホ'}
            </p>
          </ion-label>
          {stt ? <RecordChip record={stt} kind="stt" /> : null}
        </ion-item>
      </ion-list>
      <Hint>翻訳では、音声認識の言語設定にかかわらず常に「自動（多言語）」で認識します。</Hint>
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
      <ion-list inset={true}>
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
  const { settings } = useData()
  const save = useAutoSave()
  const d = settings.display
  const setD = (patch: Partial<Settings['display']>) => save((s) => ({ ...s, display: { ...s.display, ...patch } }))
  return (
    <Page title="グラス表示" back={true}>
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
        <ion-item>
          <ion-toggle
            checked={d.transcriptStrip}
            data-field="transcriptStrip"
            onionChange={(e: Event) => setD({ transcriptStrip: evChecked(e) })}
          >
            <ion-label>ヒントの下に文字起こし（3行）</ion-label>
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
          <ion-label>AI費用（概算）</ion-label>
          <ion-note slot="end">{usage ? fmtCost(usage.costUsd) : missing}</ion-note>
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
      <Hint>
        上限に達すると、その日（またはそのセッション）はAIのヒントが止まり、字幕だけが続きます。目安として、音声認識は1時間あたり約$0.29、AIは小型モデルで1時間あたり約$0.15です（大きなモデルほど高くなります）。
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
  const env = useEnv()
  const { live } = useController()
  const del = async () => {
    if (live) {
      env.overlays.toast('セッションを終了してから削除してください', 'danger')
      return
    }
    const ok = await env.overlays.confirm({
      header: 'すべてのデータを削除しますか',
      message: '会話の記録、モード、設定、保存したキーがすべて削除されます。元に戻せません。',
      confirm: 'すべて削除',
      destructive: true,
    })
    if (!ok) return
    // Re-check after the confirm (a glasses start may have begun meanwhile) and keep starts out
    // until the deletion settles, so no running session's row is erased (SPEC §11).
    const c = env.controller
    const release = c.holdStarts ? c.holdStarts() : c.getState().live ? null : () => undefined
    if (!release) {
      env.overlays.toast('セッションを終了してから削除してください', 'danger')
      return
    }
    try {
      await env.store.deleteAll()
      // Drop pushed pages in every tab (e.g. a cached 会話 detail) so deleted data is not shown.
      for (const t of ['home', 'sessions', 'settings'] as const) env.nav.popToRoot(t)
      env.overlays.toast('すべてのデータを削除しました')
      openOnboarding(env)
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    } finally {
      release()
    }
  }
  return (
    <Page title="データを削除" back={true}>
      <Hint>このスマホに保存されている次のデータを削除します。</Hint>
      <ion-list inset={true}>
        <ion-item>
          <ion-label>会話の記録（文字起こし、ヒント、費用）</ion-label>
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
            checked={settings.debugLog}
            data-field="debugLog"
            onionChange={(e: Event) => save((s) => ({ ...s, debugLog: evChecked(e) }))}
          >
            <ion-label>
              ログを記録する
              <p>不具合を調べるときだけオンにします</p>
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
    (llm && recordChip(llm, 'llm') === '接続済み' ? 1 : 0) + (stt && recordChip(stt, 'stt') === '接続済み' ? 1 : 0)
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
