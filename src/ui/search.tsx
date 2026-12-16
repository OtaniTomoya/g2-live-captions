import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { applyEndpointEdit, type SearchService, searchSchema } from '../config'
import { allowedSearx, SEARXNG_ORIGINS, TAVILY } from '../providers'
import { searchMessages, searchNames, searchOnce, testQuery } from '../search'
import { evChecked, evValue, Hint, Page } from './common'
import { useEnv } from './env'

export function SearchPage() {
  const { store, controller, nav } = useEnv()
  const [saved, setSaved] = useState(() => store.get().settings.search)
  const [enabled, enable] = useState(saved.enabled)
  const [primary, choose] = useState(saved.primary)
  const [portraits, setPortraits] = useState(saved.portraits)
  const [backup, setBackup] = useState(saved.backup)
  const [key, setKey] = useState('')
  const [remove, setRemove] = useState(false)
  const [origin, setOrigin] = useState(saved.searxng)
  const [limit, setLimit] = useState(String(saved.daily))
  const [message, say] = useState('')
  const [testing, test] = useState(false)
  const [saving, saveBusy] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const mounted = useRef(true)
  const writing = useRef(false)
  const secondary = primary === 'tavily' ? 'searxng' : 'tavily'
  const searxng = origin.trim().replace(/\/$/, '')
  const tavily = remove ? { baseUrl: TAVILY, keyOrigin: '', apiKey: '' } : applyEndpointEdit(saved.tavily, TAVILY, key)
  const draft = { enabled, portraits: enabled && portraits, primary, backup, daily: Number(limit), tavily, searxng }
  const origins = [...SEARXNG_ORIGINS].filter(allowedSearx)
  function validationError() {
    if (!/^\d+$/.test(limit) || draft.daily < 1 || draft.daily > 1000)
      return '1日の検索上限を1〜1,000の整数で入力してください。'
    if (enabled && !origins.length && primary === 'searxng')
      return '検索先を Tavily に変更するか、SearXNG を登録したビルドを使ってください。'
    if (enabled && !origins.length && backup) return '予備の検索先をオフにしてください。'
    if ((searxng && !allowedSearx(searxng)) || (enabled && (primary === 'searxng' || backup) && !searxng))
      return '登録済みのSearXNGのアドレスを選んでください。'
    if (searchSchema.safeParse(draft).success) return
    if (remove && !origins.length) return 'キーを削除するには、ウェブ検索をオフにしてください。'
    if (remove) return 'キーを削除するには、ウェブ検索をオフにするか、検索先と予備から Tavily を外してください。'
    return tavily.apiKey ? 'Tavily のAPIキーの形式を確認してください。' : 'Tavily のAPIキーを入力してください。'
  }
  const error = validationError()
  const valid = !error
  const dirty =
    enabled !== saved.enabled ||
    primary !== saved.primary ||
    backup !== saved.backup ||
    draft.portraits !== saved.portraits ||
    !!key ||
    remove ||
    origin !== saved.searxng ||
    limit !== String(saved.daily)
  function stop() {
    pending.current?.abort()
  }
  useLayoutEffect(() => {
    mounted.current = true
    const off = nav.subscribe(() => {
      if (nav.current() !== 'settings') stop()
    })
    window.addEventListener('pagehide', stop)
    return () => {
      mounted.current = false
      off()
      window.removeEventListener('pagehide', stop)
      stop()
    }
  }, [])
  async function save() {
    if (writing.current || !valid || !dirty) return
    stop()
    pending.current = null
    test(false)
    writing.current = true
    saveBusy(true)
    say('')
    try {
      await store.update((s) => {
        if (s.search !== saved || !mounted.current) throw new Error()
        return { ...s, search: draft }
      })
      if (!mounted.current) return
      setSaved(draft)
      setPortraits(draft.portraits)
      setLimit(String(draft.daily))
      setOrigin(searxng)
      setKey('')
      setRemove(false)
      say('検索設定を保存しました。')
    } catch {
      if (mounted.current) say('保存できませんでした。画面を開き直して設定を確認してください。')
    } finally {
      writing.current = false
      if (mounted.current) saveBusy(false)
    }
  }
  async function check(service: SearchService) {
    if (pending.current || writing.current || dirty || !store.active() || nav.current() !== 'settings') return
    if (saved !== store.get().settings.search) {
      say('検索設定が変更されました。画面を開き直してください。')
      return
    }
    const job = new AbortController()
    pending.current = job
    const exit = controller.historySignal
    const signal = exit ? AbortSignal.any([job.signal, exit]) : job.signal
    const current = () => (store.active() ? store.get().settings.search : undefined)
    const off = store.subscribe(() => {
      if (current() !== saved) job.abort()
    })
    test(true)
    say(searchNames[service] + ' に接続しています…')
    try {
      const result = await searchOnce({ db: store.db, signal, current }, service, testQuery)
      if (mounted.current && pending.current === job)
        say(
          signal.aborted
            ? searchMessages.cancelled
            : result.ok
              ? searchNames[service] +
                (result.hits.length ? ' に接続できました。' : ' から応答がありましたが、検索結果は0件です。')
              : searchMessages[result.reason],
        )
    } catch {
      if (mounted.current && pending.current === job) say(searchMessages.network)
    } finally {
      off()
      if (pending.current === job) {
        pending.current = null
        if (mounted.current) test(false)
      }
    }
  }
  if (controller.demo)
    return (
      <Page title="ウェブ検索" back>
        <Hint>デモでは接続先を変更できません。</Hint>
      </Page>
    )
  return (
    <Page
      title="ウェブ検索"
      back
      end={
        <ion-button strong={true} disabled={!valid || !dirty || saving} onClick={save} data-testid="search-save">
          保存
        </ion-button>
      }
    >
      <ion-list inset={true}>
        <ion-item>
          <ion-toggle
            checked={enabled}
            disabled={saving}
            data-field="searchEnabled"
            onionChange={(e: Event) => enable(evChecked(e))}
          >
            ウェブ検索を許可
          </ion-toggle>
        </ion-item>
        <ion-item>
          <ion-select
            label="検索先"
            interface="popover"
            value={primary}
            disabled={saving}
            data-field="searchPrimary"
            onionChange={(e: Event) => choose(evValue(e) as SearchService)}
          >
            <ion-select-option value="tavily">Tavily</ion-select-option>
            <ion-select-option disabled={!origins.length} value="searxng">
              SearXNG
            </ion-select-option>
          </ion-select>
        </ion-item>
        <ion-item>
          <ion-toggle
            checked={backup}
            disabled={saving || (!origins.length && !backup)}
            data-field="searchBackup"
            onionChange={(e: Event) => setBackup(evChecked(e))}
          >
            障害時は{searchNames[secondary]}も使う
          </ion-toggle>
        </ion-item>
      </ion-list>
      <ion-list inset={true}>
        <ion-item>
          <ion-toggle
            data-field="searchPortraits"
            checked={enabled && portraits}
            disabled={saving || !enabled}
            onionChange={(e: Event) => setPortraits(evChecked(e))}
          >
            公人の写真をグラスに表示
          </ion-toggle>
        </ion-item>
      </ion-list>
      <Hint>
        人名の自動検索を許可したモードで、人物の記事名と画像名をWikimediaに送ります。保存しない会話・プライベートモードでも送ります。同名の別人の写真が出ることがあります。ウェブ検索をオフにして保存すると写真もオフになります。
      </Hint>
      <Hint>
        保存だけでは送信しません。会話中の「質問する」でも入力した質問から検索語を作り、AIを合計最大3回使います。標準の「回答」を押すと、直近の発言からAIが検索の要否を判断します。検索しない場合も回答と合わせてAIを最大2回使います。プライベート・保存しない会話も対象です。検索語に会話中の人名や話題が含まれることがあります。検索先に送信し、予備を選ぶと障害時に同じ語を予備にも送信します。モードで企業名・人名の自動検索も許可した場合、プライベート・保存しない会話も含めて名前を自動で検索先に送ります。
      </Hint>
      <ion-list inset={true}>
        <ion-item>
          <ion-input
            type="password"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            label="Tavily のAPIキー"
            labelPlacement="stacked"
            data-field="searchKey"
            value={key}
            placeholder={saved.tavily.apiKey && !remove ? '保存済み（空欄で維持）' : '未設定'}
            disabled={saving || remove}
            onionInput={(e: Event) => setKey(evValue(e))}
          />
        </ion-item>
        {saved.tavily.apiKey && (
          <ion-item>
            <ion-toggle
              checked={remove}
              disabled={saving}
              data-field="searchRemove"
              onionChange={(e: Event) => {
                setRemove(evChecked(e))
                setKey('')
              }}
            >
              保存時にキーを削除
            </ion-toggle>
          </ion-item>
        )}
        {origins.length > 0 && (
          <ion-item>
            <ion-select
              interface="popover"
              label="SearXNG のアドレス"
              labelPlacement="stacked"
              value={origin}
              disabled={saving}
              data-field="searchOrigin"
              onionChange={(e: Event) => setOrigin(evValue(e))}
            >
              <ion-select-option value="">未設定</ion-select-option>
              {origins.map((o) => (
                <ion-select-option value={o} key={o}>
                  {o}
                </ion-select-option>
              ))}
            </ion-select>
          </ion-item>
        )}
      </ion-list>
      <Hint>
        {!origins.length && 'このビルドでは SearXNG は使えません。'}Tavily は api.tavily.com に接続します。SearXNG
        は個人用ビルドへの接続先の登録と、サーバー側のJSON・CORS対応が必要です。
      </Hint>
      <ion-list inset={true}>
        <ion-item>
          <ion-input
            label="1日の検索上限（1〜1,000回）"
            inputmode="numeric"
            value={limit}
            data-field="searchDaily"
            disabled={saving}
            onionInput={(e: Event) => setLimit(evValue(e))}
          />
        </ion-item>
      </ion-list>
      <Hint>
        検索先によっては料金がかかります。AIの概算費用には含みません。接続テストや予備への送信も各1回です。回数を確保した後は失敗や中止でも消費します。
      </Hint>
      {error && <Hint>{error}</Hint>}
      {saved.enabled && (
        <>
          <Hint>接続テストでは、選んだ1か所だけに「{testQuery}」を送ります。会話は送りません。</Hint>
          {testing ? (
            <ion-button expand="block" fill="outline" onClick={stop}>
              テストを中止
            </ion-button>
          ) : (
            [
              saved.primary,
              ...(saved.backup ? [saved.primary === 'tavily' ? ('searxng' as const) : ('tavily' as const)] : []),
            ].map((service) => (
              <ion-button
                key={service}
                expand="block"
                fill="outline"
                disabled={dirty || saving}
                data-test-search={service}
                onClick={() => check(service)}
              >
                {searchNames[service]} の接続テスト
              </ion-button>
            ))
          )}
        </>
      )}
      <div role="status" class="hint">
        {message}
      </div>
    </Page>
  )
}
