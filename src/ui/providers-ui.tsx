import { useState } from 'preact/hooks'
import {
  canAddRecord,
  containsIntegrationKey,
  credentialFor,
  DEFAULT_REASONING_EFFORT,
  deleteRecord,
  editRecordEndpoint,
  type LlmRecord,
  LlmRecordSchema,
  newLlmRecord,
  newSttRecord,
  originOf,
  putRecord,
  type SttRecord,
  SttRecordSchema,
  setActive,
  unsafeModelLabel,
  type ValidationIssue,
  validateLlmRecord,
  validateSttRecord,
} from '../config'
import { CUSTOM_PRESET_ID, LLM_PRESETS, type ProviderKind, SONIOX_LANGUAGES, sttPresets } from '../providers'
import { evValue, Hint, invalid, Page, RecordChip } from './common'
import { errorText, useController, useData, useEnv } from './env'
import { MicSegment } from './home'
import { switchMic } from './live'
import { LlmUseSection } from './llm-use-ui'
import { ModelPage } from './speech-model'

/** 設定 > AI / 音声認識 (SPEC §8, §11, I-111, I-122, I-126a). Keys are never rendered. */

const KIND_TITLE: Record<ProviderKind, string> = { llm: 'AI', stt: '音声認識' }

const newId = (kind: ProviderKind) => `${kind}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

function recordsOf(kind: ProviderKind, s: ReturnType<typeof useData>['settings']): readonly (LlmRecord | SttRecord)[] {
  return kind === 'llm' ? s.llmProviders : s.sttProviders
}

function subtitle(r: LlmRecord | SttRecord): string {
  const host = originOf(r.endpoint.baseUrl)?.replace(/^\w+:\/\//, '') ?? '接続先未設定'
  return r.model ? `${r.model}　${host}` : host
}

export function ProviderListPage({ kind }: { kind: ProviderKind }) {
  const env = useEnv()
  const { live } = useController()
  const { settings, pendingMic } = useData()
  const list = recordsOf(kind, settings)
  const activeId = kind === 'llm' ? settings.activeLlmId : settings.localSpeech ? null : settings.activeSttId

  const add = async () => {
    const presets =
      kind === 'llm'
        ? [
            ...LLM_PRESETS.map((p) => ({ text: p.name, value: p.id })),
            { text: 'その他（登録済みの接続先）', value: CUSTOM_PRESET_ID },
          ]
        : sttPresets().map((p) => ({ text: p.name, value: p.id }))
    const presetId = await env.overlays.choose({ header: '接続先を追加', options: presets })
    if (!presetId) return
    const rec = kind === 'llm' ? newLlmRecord(presetId, newId(kind)) : newSttRecord(presetId, newId(kind))
    env.nav.push(<ProviderDetailPage kind={kind} draft={rec} />)
  }

  return (
    <Page
      title={KIND_TITLE[kind]}
      back={true}
      end={
        <ion-button onClick={add} disabled={!canAddRecord(settings, kind)} data-testid="add-provider">
          追加
        </ion-button>
      }
    >
      {kind === 'stt' ? (
        <ion-list inset={true}>
          <ion-list-header>
            <ion-label>{live?.lensOff ? '次回のマイク' : 'マイク'}</ion-label>
          </ion-list-header>
          <ion-item lines="none">
            <MicSegment
              value={pendingMic ?? (live?.lensOff ? settings.mic : (live?.mic ?? settings.mic))}
              disabled={!!pendingMic}
              onChange={(mic) => void switchMic(env, mic)}
            />
          </ion-item>
        </ion-list>
      ) : null}
      {kind === 'stt' && live?.lensOff && (
        <Hint>
          この会話のマイクは{live.mic === 'phone' ? 'スマホ' : 'グラス'}
          です。スマホからグラス表示オンで会話を始めるとき、表示オンで復元した会話の最初の再開をスマホから行うとき、スマホから翻訳を始めるときは、ここで選んだマイクが既定になります。動作チェックでも使います。
        </Hint>
      )}
      {kind === 'stt' ? <Hint>グラスから始めたセッションは、常にグラスのマイクを使います。</Hint> : null}
      {kind === 'stt' && (
        <ion-list inset={true}>
          <ion-item button={true} detail={true} data-testid="nav-model" onClick={() => env.nav.push(<ModelPage />)}>
            <ion-label>
              端末内の音声認識モデル
              {settings.localSpeech && <p>端末内を使用中。下の接続先は外部に戻したときに使います。</p>}
            </ion-label>
          </ion-item>
        </ion-list>
      )}
      <ion-list inset={true} data-testid="provider-list">
        <ion-list-header>
          <ion-label>接続先</ion-label>
        </ion-list-header>
        {list.length === 0 ? (
          <ion-item>
            <ion-label color="medium">「追加」から接続先を登録してください</ion-label>
          </ion-item>
        ) : null}
        {list.map((r) => (
          <ion-item
            key={r.id}
            button={true}
            detail={true}
            data-record={r.id}
            onClick={() => env.nav.push(<ProviderDetailPage kind={kind} recordId={r.id} />)}
          >
            <ion-icon
              slot="start"
              name={r.id === activeId ? 'checkmark-circle' : 'ellipse-outline'}
              color={r.id === activeId ? 'primary' : 'medium'}
              aria-label={r.id === activeId ? '使用中' : undefined}
            />
            <ion-label>
              {unsafeModelLabel(r.label, settings) ? '名称を確認してください' : r.label || '名称未設定'}
              <p>
                {unsafeModelLabel(r.model, settings) || unsafeModelLabel(originOf(r.endpoint.baseUrl) ?? '', settings)
                  ? 'モデル名を確認してください'
                  : subtitle(r)}
              </p>
            </ion-label>
            <RecordChip record={r} kind={kind} />
          </ion-item>
        ))}
      </ion-list>
      <Hint>
        キーはこのスマホの中だけに保存され、入力した接続先以外には送られません。保存したキーは表示されません。
      </Hint>
      {kind === 'llm' ? <LlmUseSection /> : null}
    </Page>
  )
}

interface Draft {
  label: string
  baseUrl: string
  newKey: string
  draftKeyCleared: boolean
  model: string
  apiStyle: LlmRecord['apiStyle']
  structuredOutput: LlmRecord['structuredOutput']
  languageMode: SttRecord['languageMode']
  spokenLanguages: string[]
  restrictLanguages: boolean
  pinnedLanguage: string
}

function toDraft(r: LlmRecord | SttRecord): Draft {
  return {
    label: r.label,
    baseUrl: r.endpoint.baseUrl,
    newKey: '',
    draftKeyCleared: false,
    model: r.model,
    apiStyle: 'apiStyle' in r ? r.apiStyle : 'chat',
    structuredOutput: 'structuredOutput' in r ? r.structuredOutput : 'json_object',
    languageMode: 'languageMode' in r ? r.languageMode : 'ja',
    spokenLanguages: 'spokenLanguages' in r ? (r.spokenLanguages ?? []) : [],
    restrictLanguages: 'restrictLanguages' in r ? !!r.restrictLanguages : false,
    pinnedLanguage: 'pinnedLanguage' in r ? r.pinnedLanguage : 'en',
  }
}

/** Applies a draft to a record with key↔origin binding (editRecordEndpoint). */
export function applyDraft<T extends LlmRecord | SttRecord>(orig: T, d: Draft): T {
  const base = editRecordEndpoint(orig, d.baseUrl, d.newKey)
  if ('apiStyle' in base)
    return {
      ...base,
      label: d.label,
      model: d.model.trim(),
      apiStyle: d.apiStyle,
      structuredOutput: d.structuredOutput,
    }
  return {
    ...base,
    label: d.label,
    model: d.model.trim(),
    languageMode: d.languageMode,
    ...(base.presetId === 'soniox'
      ? { spokenLanguages: d.spokenLanguages, restrictLanguages: d.restrictLanguages }
      : {}),
    pinnedLanguage: d.pinnedLanguage.trim(),
  }
}

export function recordIssues(kind: ProviderKind, r: LlmRecord | SttRecord): ValidationIssue[] {
  const issues = kind === 'llm' ? validateLlmRecord(r as LlmRecord) : validateSttRecord(r as SttRecord)
  const schema = kind === 'llm' ? LlmRecordSchema : SttRecordSchema
  const parsed = schema.safeParse(r)
  if (!parsed.success)
    for (const i of parsed.error.issues) {
      const f = String(i.path[0] ?? '')
      if (f === 'label') issues.push({ field: `${kind}.label`, message: '名前は40文字以内にしてください' })
    }
  return issues
}

/**
 * Edit form for one provider record. `existing` false = unsaved draft from a preset.
 * Save stays disabled until the record validates; the key field never shows the stored key.
 */
export function ProviderForm<T extends LlmRecord | SttRecord>({
  kind,
  record,
  existing,
  onSaved,
  compact = false,
}: {
  kind: ProviderKind
  record: T
  existing: boolean
  onSaved?: (r: T) => void
  compact?: boolean
}) {
  const env = useEnv()
  if (import.meta.env.DEV && env.controller.demo)
    return <Hint>デモでは接続先を変更したり、キーを入力したりできません。</Hint>
  const {
    settings: { localSpeech },
  } = useData()
  const offline = kind === 'stt' && !!localSpeech
  const [d, setD] = useState<Draft>(() => {
    const draft = toDraft(record)
    if (unsafeModelLabel(record.model, env.store.get().settings)) draft.model = ''
    if (unsafeModelLabel(record.label, env.store.get().settings)) draft.label = ''
    return draft
  })
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  const next = applyDraft(record, d)
  const issues = recordIssues(kind, next)
  if (containsIntegrationKey(next.endpoint.apiKey, env.store.get().settings))
    issues.push({ field: kind + '.apiKey', message: '他の連携用のキーは使用できません' })
  if (
    unsafeModelLabel(next.model, env.store.get().settings) ||
    (next.endpoint.apiKey && next.model.includes(next.endpoint.apiKey))
  )
    issues.push({ field: kind + '.model', message: 'モデル名にキーは使えません' })
  if (
    unsafeModelLabel(next.label, env.store.get().settings) ||
    (next.endpoint.apiKey && next.label.includes(next.endpoint.apiKey))
  )
    issues.push({ field: kind + '.label', message: '名前にキーは使えません' })
  const activate = compact && kind === 'stt'
  const dirty =
    (activate && env.store.get().settings.activeSttId !== record.id) ||
    !existing ||
    JSON.stringify(next) !== JSON.stringify(record)
  const hasSavedKey = credentialFor(record.endpoint) !== null
  const sameSavedOrigin = hasSavedKey && originOf(d.baseUrl) === record.endpoint.keyOrigin
  const keyWillDrop = hasSavedKey && !sameSavedOrigin && d.newKey.trim() === ''
  const touch = (k: string) => setTouched((t) => (t[k] ? t : { ...t, [k]: true }))
  const set = <K extends Exclude<keyof Draft, 'draftKeyCleared'>>(k: K, v: Draft[K]) => {
    setD((x) => {
      // A key typed before a URL edit belongs to the previous origin, even before the first save.
      if (k === 'baseUrl' && x.newKey) {
        const origin = originOf(String(v))
        if (!origin || origin !== originOf(x.baseUrl))
          return { ...x, baseUrl: String(v), newKey: '', draftKeyCleared: true }
      }
      if (k === 'newKey') return { ...x, newKey: String(v), draftKeyCleared: false }
      return { ...x, [k]: v }
    })
    touch(k === 'newKey' ? 'apiKey' : k)
  }
  const err = (field: string): string | undefined => {
    const i = issues.find((x) => x.field === `${kind}.${field}`)
    if (!i) return undefined
    const value =
      field === 'apiKey' ? d.newKey : field === 'baseUrl' ? d.baseUrl : (d as unknown as Record<string, string>)[field]
    return touched[field] || (value ?? '') !== '' || (field === 'apiKey' && keyWillDrop) ? i.message : undefined
  }
  const hosted = kind === 'stt' && record.presetId === 'hosted'
  const geminiSpeech = kind === 'stt' && record.presetId === 'gemini-speech'
  const realtime = kind === 'stt' && record.presetId === 'realtime'
  const soniox = kind === 'stt' && record.presetId === 'soniox'
  const languages =
    soniox && typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['ja'], { type: 'language' }) : null
  const choices = () =>
    SONIOX_LANGUAGES.map((code) => (
      <ion-select-option key={code} value={code}>
        {languages?.of(code) ?? code}
      </ion-select-option>
    ))
  const custom = record.presetId === CUSTOM_PRESET_ID

  const save = async () => {
    setSaving(true)
    try {
      await env.store.update((s) => {
        let out = kind === 'llm' ? putRecord(s, 'llm', next as LlmRecord) : putRecord(s, 'stt', next as SttRecord)
        const active = kind === 'llm' ? out.activeLlmId : out.activeSttId
        if (activate || (kind === 'llm' && (active === null || !recordsOf(kind, out).some((r) => r.id === active))))
          out = setActive(out, kind, next.id)
        return out
      })
      setD((x) => ({ ...x, newKey: '', draftKeyCleared: false }))
      setTouched({})
      env.overlays.toast('保存しました', 'success')
      onSaved?.(next)
    } catch (e) {
      env.overlays.toast(e instanceof RangeError ? '接続先が多すぎます（最大20件）' : errorText(e, env), 'danger')
    } finally {
      setSaving(false)
    }
  }

  const test = async () => {
    setTesting(true)
    try {
      const r =
        kind === 'llm'
          ? // 考える量 is set per use (SPEC §8.1); the record test sends the default 最小.
            await env.controller.testLlm({ ...(next as LlmRecord), reasoningEffort: DEFAULT_REASONING_EFFORT })
          : await env.controller.testStt(next as SttRecord)
      const text = r.ok && r.note ? `${r.message}（${r.note}）` : r.message
      env.overlays.toast(errorText(new Error(text), env), r.ok ? 'success' : 'danger')
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    } finally {
      setTesting(false)
    }
  }

  return (
    <div data-testid="provider-form">
      <ion-list inset={true}>
        {compact ? null : (
          <ion-item>
            <ion-input
              label="名前"
              labelPlacement="stacked"
              value={d.label}
              maxlength={40}
              ref={invalid(err('label'))}
              errorText={err('label')}
              data-field="label"
              onionInput={(e: Event) => set('label', evValue(e))}
            />
          </ion-item>
        )}
        <ion-item>
          <ion-input
            label="接続先（ベースURL）"
            labelPlacement="stacked"
            type="url"
            inputmode="url"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            placeholder={kind === 'llm' ? 'https://…/v1' : 'wss://…/v1'}
            readonly={soniox || realtime || geminiSpeech || hosted}
            value={d.baseUrl}
            ref={invalid(err('baseUrl'))}
            errorText={err('baseUrl')}
            data-field="baseUrl"
            onionInput={(e: Event) => set('baseUrl', evValue(e))}
            onionBlur={() => touch('baseUrl')}
          />
        </ion-item>
        <ion-item>
          <ion-input
            label="モデル"
            labelPlacement="stacked"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            placeholder={kind === 'llm' ? '例: 使いたいモデルのID' : soniox ? 'stt-rt-v6' : 'nova-3'}
            readonly={realtime || geminiSpeech}
            value={d.model}
            maxlength={kind === 'llm' ? 200 : 100}
            ref={invalid(err('model'))}
            errorText={err('model')}
            data-field="model"
            onionInput={(e: Event) => set('model', evValue(e))}
            onionBlur={() => touch('model')}
          />
        </ion-item>
        <ion-item>
          <ion-input
            label={custom ? 'APIキー（不要なら空欄）' : 'APIキー'}
            labelPlacement="stacked"
            type="password"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            placeholder={sameSavedOrigin ? '保存済み' : '未設定'}
            value={d.newKey}
            ref={invalid(err('apiKey'))}
            errorText={err('apiKey')}
            data-field="apiKey"
            onionInput={(e: Event) => set('newKey', evValue(e))}
            onionBlur={() => touch('apiKey')}
          />
        </ion-item>
      </ion-list>
      <Hint>
        {d.draftKeyCleared && '接続先を変更したため、入力中のキーを消去しました。'}
        {keyWillDrop &&
          (d.draftKeyCleared
            ? '保存すると以前のキーも削除されます。'
            : '接続先を変更したため、保存すると以前のキーは削除されます。')}
        {sameSavedOrigin
          ? 'キーは保存済みです。変えるときだけ入力してください。'
          : custom
            ? 'キーが必要な場合は、この接続先で発行したキーを入力してください。'
            : '接続先のサービスで発行したキーを入力してください。'}
      </Hint>
      {kind === 'llm' ? (
        <ion-list inset={true}>
          <ion-item>
            <ion-select
              label="APIの形式"
              value={d.apiStyle}
              interface="popover"
              data-field="apiStyle"
              onionChange={(e: Event) => set('apiStyle', evValue(e) === 'responses' ? 'responses' : 'chat')}
            >
              <ion-select-option value="chat">Chat Completions</ion-select-option>
              <ion-select-option value="responses">Responses</ion-select-option>
            </ion-select>
          </ion-item>
          <ion-item>
            <ion-select
              label="構造化出力"
              value={d.structuredOutput}
              interface="popover"
              data-field="structuredOutput"
              onionChange={(e: Event) => {
                const v = evValue(e)
                if (v === 'json_schema' || v === 'json_object' || v === 'prompt') set('structuredOutput', v)
              }}
            >
              <ion-select-option value="json_schema">JSONスキーマ</ion-select-option>
              <ion-select-option value="json_object">JSONモード</ion-select-option>
              <ion-select-option value="prompt">指示文のみ</ion-select-option>
            </ion-select>
          </ion-item>
        </ion-list>
      ) : (
        <ion-list inset={true}>
          <ion-item>
            <ion-select
              label="言語"
              value={d.languageMode}
              interface="popover"
              data-field="languageMode"
              onionChange={(e: Event) => {
                const v = evValue(e)
                if (v === 'ja' || v === 'pinned' || v === 'multi') set('languageMode', v)
              }}
            >
              <ion-select-option value="ja">日本語</ion-select-option>
              <ion-select-option value="pinned">{soniox ? 'ほかの言語を優先' : 'ほかの言語に固定'}</ion-select-option>
              <ion-select-option value="multi">自動（多言語）</ion-select-option>
            </ion-select>
          </ion-item>
          {soniox && d.languageMode === 'multi' ? (
            <>
              <ion-item>
                <ion-select
                  label="話す言語"
                  placeholder="すべての言語"
                  multiple={true}
                  cancelText="キャンセル"
                  okText="決定"
                  data-field="spokenLanguages"
                  value={d.spokenLanguages}
                  onionChange={(e: Event) =>
                    set('spokenLanguages', (e as CustomEvent<{ value: string[] }>).detail.value)
                  }
                >
                  {choices()}
                </ion-select>
              </ion-item>
              <ion-item>
                <ion-toggle
                  data-field="restrictLanguages"
                  checked={d.restrictLanguages}
                  onionChange={(e: Event) =>
                    set('restrictLanguages', (e as CustomEvent<{ checked: boolean }>).detail.checked)
                  }
                >
                  選んだ言語を強く優先
                </ion-toggle>
              </ion-item>
              {err('spokenLanguages') && <Hint>{err('spokenLanguages')}</Hint>}
            </>
          ) : null}
          {soniox && d.languageMode === 'pinned' ? (
            <ion-item>
              <ion-select
                label="優先する言語"
                data-field="pinnedLanguage"
                interface="popover"
                value={d.pinnedLanguage}
                onionChange={(e: Event) => set('pinnedLanguage', evValue(e))}
              >
                {choices()}
              </ion-select>
            </ion-item>
          ) : d.languageMode === 'pinned' ? (
            <ion-item>
              <ion-input
                label="言語コード"
                labelPlacement="stacked"
                placeholder="en"
                autocapitalize="off"
                value={d.pinnedLanguage}
                maxlength={16}
                ref={invalid(err('pinnedLanguage'))}
                errorText={err('pinnedLanguage')}
                data-field="pinnedLanguage"
                onionInput={(e: Event) => set('pinnedLanguage', evValue(e))}
              />
            </ion-item>
          ) : null}
        </ion-list>
      )}
      {soniox ? (
        <Hint>
          Soniox
          の米国接続先を使います。接続中は無音の間も料金がかかります。接続テストは無音を送り、音声認識の料金がかかる場合があります。言語を優先しても別の言語で認識されることがあります。翻訳モードでは日本語と英語を手がかりに自動判定します。
        </Hint>
      ) : null}
      {hosted ? (
        <Hint>
          音声を上記のサーバーに送ります。接続テストでは約0.5秒の無音を送ります。管理者に保存方針と料金を確認してください。字幕は発話の区切りごとに表示されます。話者の名前はサーバーによる推定です。
        </Hint>
      ) : null}
      {geminiSpeech ? (
        <Hint>
          音声はGoogleに送信され、料金がかかる場合があります。発話を約5秒までの区間に分け、区間ごとに1日のAI呼び出しを1回使います。接続テストも約0.5秒の無音を送り、1回使います。字幕は区切りの後に表示されます。生成AIが話していない内容を補うことがあります。音声認識用のAPIキーはこの端末に保存します。
        </Hint>
      ) : null}
      {realtime ? (
        <Hint>
          音声はOpenAIに送信され、料金がかかります。接続テストは約0.5秒の無音を送ります。音声認識専用のAPIキーをこの端末に保存します。翻訳モードでは日本語と英語を手がかりにします。自動認識では発話の言語が分からず、会話中に翻訳されない場合があります。
        </Hint>
      ) : null}
      {kind === 'stt' && !soniox && !realtime && !geminiSpeech && !hosted && d.languageMode === 'multi' ? (
        <Hint>1回の会話で2つの言語が混ざるときに使います。</Hint>
      ) : null}
      {offline && <Hint>端末内の認識を使用中です。外部の設定を保存しても認識先は切り替わりません。</Hint>}
      {kind === 'llm' ? <Hint>接続テストも1日のAI呼び出しに1回分として数えます。</Hint> : null}
      <div class="ion-padding" style={{ display: 'flex', gap: '10px' }}>
        <ion-button
          style={{ flex: 1 }}
          fill="outline"
          disabled={offline || issues.length > 0 || testing}
          data-testid="test-provider"
          onClick={test}
        >
          {testing ? <ion-spinner name="crescent" /> : '接続テスト'}
        </ion-button>
        <ion-button
          style={{ flex: 1 }}
          disabled={issues.length > 0 || !dirty || saving}
          data-testid="save-provider"
          onClick={save}
        >
          保存
        </ion-button>
      </div>
    </div>
  )
}

export function ProviderDetailPage({
  kind,
  recordId,
  draft,
}: {
  kind: ProviderKind
  recordId?: string
  draft?: LlmRecord | SttRecord
}) {
  const env = useEnv()
  const { settings } = useData()
  const [savedId, setSavedId] = useState<string | undefined>(recordId)
  const stored = savedId ? recordsOf(kind, settings).find((r) => r.id === savedId) : undefined
  const record = stored ?? draft
  if (!record)
    return (
      <Page title={KIND_TITLE[kind]} back={true}>
        <div class="empty">この接続先は削除されました。</div>
      </Page>
    )
  const activeId = kind === 'llm' ? settings.activeLlmId : settings.activeSttId
  const local = kind === 'stt' && !!settings.localSpeech
  const isActive = stored !== undefined && stored.id === activeId

  const del = async () => {
    const ok = await env.overlays.confirm({
      header: 'この接続先を削除しますか',
      message: '保存したキーも削除されます。',
      confirm: '削除',
      destructive: true,
    })
    if (!ok || !stored) return
    try {
      await env.store.update((s) => deleteRecord(s, kind, stored.id))
      env.nav.pop()
      env.overlays.toast('削除しました')
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    }
  }

  return (
    <Page
      title={unsafeModelLabel(record.label, settings) ? KIND_TITLE[kind] : record.label || KIND_TITLE[kind]}
      back={true}
    >
      <ProviderForm
        key={`${record.id}-${stored ? 'saved' : 'draft'}`}
        kind={kind}
        record={record}
        existing={stored !== undefined}
        onSaved={(r) => setSavedId(r.id)}
      />
      {stored ? (
        <ion-list inset={true}>
          <ion-item
            button={!isActive}
            detail={false}
            disabled={isActive}
            data-testid="select-provider"
            onClick={() =>
              void env.store
                .update((s) => setActive(s, kind, stored.id))
                .then(() =>
                  env.overlays.toast(
                    local
                      ? '外部に戻したときの接続先を保存しました。'
                      : unsafeModelLabel(stored.label, settings)
                        ? '接続先を選択しました'
                        : `${stored.label} を使います`,
                    'success',
                  ),
                )
                .catch((e: unknown) => env.overlays.toast(errorText(e, env), 'danger'))
            }
          >
            <ion-label color={isActive ? 'medium' : 'primary'}>
              {local
                ? isActive
                  ? '外部に戻したときの接続先'
                  : '外部に戻したときの接続先にする'
                : isActive
                  ? '使用中の接続先'
                  : 'この接続先を使う'}
            </ion-label>
          </ion-item>
          <ion-item button={true} detail={false} onClick={del} data-testid="delete-provider">
            <ion-label color="danger">この接続先を削除</ion-label>
          </ion-item>
        </ion-list>
      ) : null}
    </Page>
  )
}
