import { useState } from 'preact/hooks'
import {
  activeLlm,
  effortForUse,
  isReducedEffort,
  LLM_USES,
  type LlmUse,
  type LlmUseSetting,
  llmForUse,
  REASONING_EFFORTS,
  type ReasoningEffort,
  recordForUse,
  type Settings,
  USE_DEFAULT_EFFORT,
  unsafeModelLabel,
} from '../config'
import { evValue, Hint } from './common'
import { type Env, errorText, useController, useData, useEnv } from './env'

/** 設定 > AI > 用途ごとのAI (SPEC §8.1, owner decision 2026-12-14). */

export const USE_LABEL: Readonly<Record<LlmUse, string>> = {
  cues: 'ライブのヒント',
  actions: 'クイックアクション',
  summary: '要約',
  translate: '翻訳',
}

const USE_DETAIL: Readonly<Record<LlmUse, string>> = {
  cues: '会話中の自動ヒント、沈黙時の声かけ、定期まとめ',
  actions: 'グラスやスマホから呼び出す操作',
  summary: '会話の要約と議事録の作成',
  translate: '翻訳モード',
}

/** 考える量 labels (SPEC §8). */
export const REASONING_EFFORT_LABEL: Readonly<Record<ReasoningEffort, string>> = {
  auto: '自動（送らない）',
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
}

/** Row subtitle: AI record, model, 考える量 as the use will send them. */
function useSummary(s: Settings, use: LlmUse): string {
  const r = recordForUse(s, use)
  if (!r) return 'AIが未選択です'
  const eff = llmForUse(s, use)
  const name = r.id === s.llmUse[use].recordId ? r.label || '名称未設定' : '既定のAI'
  const model = eff?.model ? `　${eff.model}` : ''
  if (unsafeModelLabel(name, s) || unsafeModelLabel(model, s)) return 'AIの設定を確認してください'
  return `${name}${model}　考える量: ${REASONING_EFFORT_LABEL[effortForUse(s, use)]}`
}

export function LlmUseSection() {
  const env = useEnv()
  const { settings } = useData()
  return (
    <>
      <ion-list inset={true} data-testid="llm-use-list">
        <ion-list-header>
          <ion-label>用途ごとのAI</ion-label>
        </ion-list-header>
        {LLM_USES.map((u) => (
          <ion-item key={u} button={true} detail={true} data-use={u} onClick={() => openUseSheet(env, u)}>
            <ion-label>
              {USE_LABEL[u]}
              <p>{useSummary(settings, u)}</p>
            </ion-label>
          </ion-item>
        ))}
      </ion-list>
      <Hint>即答が必要な用途は「最小」、正確さ優先は「中」以上がおすすめです。</Hint>
    </>
  )
}

export function openUseSheet(env: Env, use: LlmUse): void {
  let h: { dismiss(): void } | null = null
  h = env.overlays.present(<LlmUseSheet use={use} close={() => h?.dismiss()} />, { sheet: 0.75 })
}

/** One use: AI record (default or a record), model override (blank = the record's), 考える量. */
export function LlmUseSheet({ use, close }: { use: LlmUse; close: () => void }) {
  const env = useEnv()
  const { settings } = useData()
  const { live } = useController()
  const recover = use === 'summary' && live?.minutesBlocked
  const stored = settings.llmUse[use]
  const [recordId, setRecordId] = useState<string | null>(
    stored.recordId !== null && settings.llmProviders.some((r) => r.id === stored.recordId) ? stored.recordId : null,
  )
  const [model, setModel] = useState(unsafeModelLabel(stored.model ?? '', settings) ? '' : (stored.model ?? ''))
  const [effort, setEffort] = useState<ReasoningEffort>(effortForUse(settings, use))
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const def = activeLlm(settings)
  const record = (recordId === null ? undefined : settings.llmProviders.find((r) => r.id === recordId)) ?? def
  const next: LlmUseSetting = {
    recordId,
    model: model.trim() === '' ? null : model.trim(),
    effort: effort === USE_DEFAULT_EFFORT[use] ? null : effort,
  }
  const secret = unsafeModelLabel(model.trim() || record?.model || '', settings)
  const dirty = JSON.stringify(next) !== JSON.stringify(stored)
  const draft: Settings = { ...settings, llmUse: { ...settings.llmUse, [use]: next } }

  const save = async () => {
    if (secret) return
    setSaving(true)
    try {
      await env.store.update((s) => ({ ...s, llmUse: { ...s.llmUse, [use]: next } }))
      env.overlays.toast('保存しました', 'success')
      close()
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    } finally {
      setSaving(false)
    }
  }

  const test = async () => {
    if (secret) return
    const eff = llmForUse(draft, use)
    if (!eff) return
    setTesting(true)
    try {
      const r = await env.controller.testLlm(eff)
      const text = r.ok && r.note ? `${r.message}（${r.note}）` : r.message
      env.overlays.toast(errorText(new Error(text), env), r.ok ? 'success' : 'danger')
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    } finally {
      setTesting(false)
    }
  }

  return (
    <>
      <ion-header>
        <ion-toolbar>
          <ion-title>{USE_LABEL[use]}</ion-title>
          <ion-buttons slot="end">
            <ion-button onClick={close}>閉じる</ion-button>
          </ion-buttons>
        </ion-toolbar>
      </ion-header>
      <ion-content color="light" data-testid="llm-use-sheet">
        <Hint>{USE_DETAIL[use]}に使うAIです。</Hint>
        {use === 'summary' && effort !== 'auto' ? (
          <Hint>
            {isReducedEffort(effort)
              ? '終了時の議事録でも、非対応と分かっていない限り初回から指定を試します。AIに断られると、その回の分は追加されません。'
              : 'アプリを開いてから自動の要約や議事録でこの指定が使えると分かるまでは、終了時の議事録の「考える量」をAIに任せます。'}
            失敗しても送り直しません。料金がかかる場合があります。
          </Hint>
        ) : null}
        {recover ? (
          <Hint>
            設定に問題がなければ、変更せずに保存できます。前回の失敗から30秒以上たった後の発言で、議事録の作成を再試行します。
          </Hint>
        ) : null}
        <ion-list inset={true}>
          <ion-item>
            <ion-select
              label="AI"
              value={recordId ?? ''}
              interface="popover"
              data-field="use-record"
              onionChange={(e: Event) => {
                const v = evValue(e)
                setRecordId(v === '' ? null : v)
              }}
            >
              <ion-select-option value="">
                既定のAI
                {def ? `（${unsafeModelLabel(def.label, settings) ? '名称未設定' : def.label || '名称未設定'}）` : ''}
              </ion-select-option>
              {settings.llmProviders.map((r) => (
                <ion-select-option key={r.id} value={r.id}>
                  {unsafeModelLabel(r.label, settings) ? '名称未設定' : r.label || '名称未設定'}
                </ion-select-option>
              ))}
            </ion-select>
          </ion-item>
          <ion-item>
            <ion-input
              label="モデル"
              labelPlacement="stacked"
              autocapitalize="off"
              autocorrect="off"
              spellcheck={false}
              placeholder={
                record?.model && !unsafeModelLabel(record.model, settings)
                  ? `${record.model}（接続先のモデル）`
                  : '接続先のモデル'
              }
              value={model}
              maxlength={200}
              data-field="use-model"
              onionInput={(e: Event) => setModel(evValue(e))}
            />
          </ion-item>
          <ion-item>
            <ion-select
              label="考える量"
              value={effort}
              interface="popover"
              data-field="use-effort"
              onionChange={(e: Event) => {
                const v = REASONING_EFFORTS.find((x) => x === evValue(e))
                if (v) setEffort(v)
              }}
            >
              {REASONING_EFFORTS.map((v) => (
                <ion-select-option key={v} value={v}>
                  {REASONING_EFFORT_LABEL[v]}
                  {v === USE_DEFAULT_EFFORT[use] ? '（標準）' : ''}
                </ion-select-option>
              ))}
            </ion-select>
          </ion-item>
        </ion-list>
        {secret && <Hint>モデル名に保存済みのキーや通知専用キー、質問受付・台本転送のキーは使えません。</Hint>}
        <Hint>
          モデルを空欄にすると接続先のモデルを使います。キーはその接続先にだけ送られます。即答が必要な用途は「最小」、正確さ優先は「中」以上。
        </Hint>
        <div class="ion-padding" style={{ display: 'flex', gap: '10px' }}>
          <ion-button
            style={{ flex: 1 }}
            fill="outline"
            disabled={secret || !record || testing}
            data-testid="use-test"
            onClick={test}
          >
            {testing ? <ion-spinner name="crescent" /> : '接続テスト'}
          </ion-button>
          <ion-button
            style={{ flex: 1 }}
            disabled={secret || (!dirty && !recover) || saving}
            data-testid="use-save"
            onClick={save}
          >
            保存
          </ion-button>
        </div>
      </ion-content>
    </>
  )
}
