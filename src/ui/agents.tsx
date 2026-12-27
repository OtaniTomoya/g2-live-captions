import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type AgentKind, agentEdit, agentIssue, agentTypes, testAgent } from '../agent'
import { type AgentRecord, containsStoredKey, MAX_RECORDS, redact, type Settings, unsafeModelLabel } from '../config'
import { agentBases } from '../providers'
import { agentModel, COMMAND_SUCCESS, sendCommand } from '../terminal'
import { evValue, Hint, Page } from './common'
import { useData } from './env'
import { useOperation } from './recap'

type Draft = {
  clearId?: boolean
  original?: AgentRecord
  kind: AgentKind
  label: string
  base: string
  model: string
  key: string
}
function blank(kind: AgentKind): Draft {
  return { kind, label: '', base: '', model: '', key: '' }
}
export function AgentsPage() {
  const { settings } = useData()
  const { env, run, stop, busy, status, report } = useOperation()
  const { store, controller, overlays } = env
  const [draft, set] = useState<Draft>()
  const testing = useRef(false)
  const rows = settings.agents
  const edit = (patch: Partial<Draft>) => {
    if (draft && !busy) {
      set({ ...draft, ...patch })
      report('')
    }
  }
  useLayoutEffect(() => {
    report('')
    set(undefined)
    return () => {
      if (testing.current) stop()
    }
  }, [settings])
  const change = async (fn: (s: Settings) => Settings, active: () => boolean) => {
    await store.update((s) => {
      if (s !== settings || !active()) throw new Error()
      return fn(s)
    })
    if (active()) {
      set(undefined)
      report('保存しました。')
    }
  }
  const protectedId =
    draft?.kind === 'openclaw' &&
    draft.original?.kind === 'openclaw' &&
    !draft.clearId &&
    unsafeModelLabel(draft.original.model, settings)
  const save = (e: Event) =>
    run(e, async (_, active) => {
      if (!draft) return
      const { kind, label, model, base, key, original } = draft
      if (original && !rows.includes(original)) {
        report('設定が変わりました。開き直してください。')
        return
      }
      const row = {
        id: original?.id ?? crypto.randomUUID(),
        revision: crypto.randomUUID(),
        kind,
        label: label.trim(),
        model: model.trim(),
        endpoint: agentEdit(original, kind, base, key),
      }
      if (protectedId && !row.model) return report('IDを再入力するか、解除してください。')
      const issue = agentIssue(row, settings)
      if (issue) {
        report(issue)
        return
      }
      await change(
        (s) => ({
          ...s,
          askAgentId: original?.id === s.askAgentId ? null : s.askAgentId,
          agents: original ? rows.map((a) => (a === original ? row : a)) : [...rows, row],
        }),
        active,
      )
    })
  const action = (e: Event, row: AgentRecord, task: 'memory' | 'remove' | 'select' | 'test' | 'device' | 'lens') =>
    run(e, async (signal, active) => {
      if (settings !== store.get().settings || !active()) return
      if (task === 'lens') {
        const issue = agentIssue(row, settings)
        if (issue) return report(issue)
        const current = () => active() && !controller.demo && settings === store.get().settings && !settings.privateMode
        const ready = () => current() && controller.canShowAgentAnswer?.(settings) === true
        const unavailable = 'グラスを待機画面に戻してからお試しください。'
        if (!ready()) return report(unavailable)
        const prompt = '「受信しました」とだけ返信してください。'
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(60000)])
        testing.current = true
        try {
          const ok = await overlays.confirm({
            signal: deadline,
            header: 'グラスへの表示を試しますか？',
            message: redact(
              '接続' +
                (rows.indexOf(row) + 1) +
                ' ' +
                row.label +
                '（' +
                agentModel(row) +
                '） ' +
                row.endpoint.baseUrl +
                ' に次の指示を送ります。' +
                prompt +
                ' 接続先で記録、課金、操作の実行が行われる場合があります。受信を止めても操作は取り消せません。',
              settings,
            ),
            confirm: 'テスト送信',
          })
          if (!current()) return
          if (!ok || deadline.aborted) return report('送信しませんでした。')
          if (!ready()) return report(unavailable)
          report('グラスに表示する回答を待っています。')
          let answer = ''
          const result = await sendCommand(store.db, settings, row, prompt, signal, ready, (value) => {
            answer = value
          })
          if (settings !== store.get().settings) return
          if (!current()) return report('受信を停止しました。接続先の処理は続く場合があります。')
          if (result !== COMMAND_SUCCESS) return report(result)
          report(
            controller.showAgentAnswer?.(settings, row.id, answer)
              ? 'グラスに表示を依頼しました。回答が見えるか確認してください。'
              : '回答を受信しましたが、グラスには表示できませんでした。',
          )
        } finally {
          testing.current = false
        }
        return
      }
      if (task === 'device') {
        if (
          controller.demo ||
          settings.privateMode ||
          row.kind !== 'openclaw' ||
          !row.model ||
          agentIssue(row, settings)
        )
          return report('通常モードで接続設定とエージェントIDを確認してください。')
        const current = () => active() && settings === store.get().settings
        const existing = row.device
        if (
          !(await overlays.confirm({
            signal,
            header: existing ? '機器の接続を確認しますか？' : '機器の鍵を作成しますか？',
            message: existing
              ? '同じ接続先にキーと機器の署名を送り、読み書きと操作承認の権限を確認します。機器登録の申請が届く場合があります。信頼できる専用の接続先でのみ続けてください。'
              : 'この接続専用の秘密鍵を端末の設定に保存します。まだ通信しません。接続設定を編集して保存するか削除すると鍵は消えます。接続先の登録は別途解除してください。',
            confirm: existing ? '確認する' : '作成する',
          })) ||
          !current()
        )
          return
        testing.current = true
        try {
          const gateway = await import('../gateway')
          if (!current()) return
          if (!existing) {
            const device = await gateway.createDevice(row)
            if (current())
              await change((s) => ({ ...s, agents: rows.map((a) => (a === row ? { ...row, device } : a)) }), active)
          } else {
            const result = await gateway.checkGateway(settings, row, signal, current)
            if (current()) report(redact(row.label, settings) + '　' + result)
          }
        } catch {
          if (current()) report('機器の設定を利用できません。端末の対応と保存先を確認してください。')
        } finally {
          testing.current = false
        }
        return
      }
      if (task === 'test') {
        if (controller.demo) return report('デモでは接続できません。')
        testing.current = true
        const message = await testAgent(settings, row.id, signal).finally(() => {
          testing.current = false
        })
        if (active() && store.get().settings === settings) report(redact(row.label, settings) + '　' + message)
        return
      }
      if (task === 'memory') {
        if (controller.demo || row.id !== settings.defaultAgentId || row.kind === 'model') return
        if (settings.memoryConsent) {
          await change((s) => ({ ...s, memoryConsent: undefined }), active)
          return
        }
        const issue = agentIssue(row, settings)
        if (issue) return report(issue)
        if (!store.summaryDestination()) return report('通常モードで議事録をオンにし、要約用のAIを設定してください。')
        if (
          !(await overlays.confirm({
            signal,
            header: '会話の要約を自動で共有しますか？',
            message: redact(
              '接続' +
                (rows.indexOf(row) + 1) +
                '　' +
                row.label +
                '　' +
                agentTypes[row.kind] +
                '　' +
                agentModel(row) +
                '　' +
                row.endpoint.baseUrl +
                '。これから保存する会話の自動要約を送信し、記憶を依頼します。録音前に全員の同意を得てください。料金が発生したり、接続先で操作が実行されたりする場合があります。送信は取り消せず、このアプリで削除しても接続先の記録は残ります。',
              settings,
            ),
            confirm: '自動共有を許可する',
          })) ||
          !active() ||
          controller.demo
        )
          return
        await store.grantMemory(settings, active)
        if (active()) report('次の会話から要約を自動で共有します。')
        return
      }
      if (task === 'select') {
        const next = row.id === settings.defaultAgentId ? null : row.id
        await change((s) => ({ ...s, defaultAgentId: next }), active)
        return
      }
      if (
        !(await overlays.confirm({
          signal,
          header: '接続設定を削除しますか？',
          message: '端末の接続設定とキーを削除します。接続先の記録は残ります。',
          confirm: '削除する',
        }))
      )
        return
      await change(
        (s) => ({
          ...s,
          askAgentId: s.askAgentId === row.id ? null : s.askAgentId,
          agents: rows.filter((a) => a !== row),
          defaultAgentId: s.defaultAgentId === row.id ? null : s.defaultAgentId,
        }),
        active,
      )
    })
  if (controller.demo)
    return (
      <Page back title="エージェント接続">
        <Hint>デモでは接続設定を変更できません。</Hint>
      </Page>
    )
  const bases = draft ? agentBases(draft.kind) : []
  return (
    <Page back title="エージェント接続">
      <Hint>
        保存や既定の変更だけでは通信しません。「接続を確認」は選んだ接続先にキーを送り、モデル一覧を取得します。質問やコマンドは送りません。
      </Hint>
      <Hint>
        Hermes と OpenClaw
        のキーには管理者権限が含まれる場合があります。信頼できる専用の接続先だけを使ってください。接続先での記録や料金は各サービスの設定に従います。
      </Hint>
      {draft ? (
        <>
          <ion-list inset>
            <ion-item>
              <ion-select
                cancelText="キャンセル"
                okText="決定"
                label="種類"
                value={draft.kind}
                disabled={busy}
                onionChange={(e: Event) => {
                  const kind = evValue(e) as AgentKind
                  if (!busy && kind !== draft.kind && Object.hasOwn(agentTypes, kind))
                    edit({ ...blank(kind), label: draft.label })
                }}
              >
                {Object.entries(agentTypes).map(([kind, title]) => (
                  <ion-select-option key={kind} value={kind}>
                    {title}
                  </ion-select-option>
                ))}
              </ion-select>
            </ion-item>
            <ion-item>
              <ion-input
                label="表示名"
                maxlength={40}
                value={draft.label}
                disabled={busy}
                onionInput={(e: Event) => edit({ label: evValue(e) })}
              />
            </ion-item>
            {bases.length > 0 && (
              <>
                <ion-item>
                  <ion-select
                    cancelText="キャンセル"
                    okText="決定"
                    label="接続先"
                    labelPlacement="stacked"
                    value={draft.base}
                    disabled={busy}
                    onionChange={(e: Event) => {
                      const base = evValue(e)
                      if (base !== draft.base) edit({ base, key: '' })
                    }}
                  >
                    {bases.map((url) => (
                      <ion-select-option key={url} value={url}>
                        {url}
                      </ion-select-option>
                    ))}
                  </ion-select>
                </ion-item>
                {draft.kind !== 'hermes' && (
                  <ion-item>
                    <ion-input
                      label={draft.kind === 'model' ? 'モデル名' : 'エージェントID（任意）'}
                      labelPlacement="stacked"
                      maxlength={200}
                      value={draft.model}
                      disabled={busy}
                      onionInput={(e: Event) => edit({ model: evValue(e) })}
                    />
                  </ion-item>
                )}
                <ion-item>
                  <ion-input
                    key={draft.kind + draft.base}
                    type="password"
                    autocomplete="off"
                    label="専用キー"
                    labelPlacement="stacked"
                    placeholder={
                      draft.original?.kind === draft.kind && draft.original.endpoint.baseUrl === draft.base
                        ? '空欄で変更なし'
                        : 'キーを入力'
                    }
                    disabled={busy || !bases.includes(draft.base)}
                    value={draft.key}
                    onionInput={(e: Event) => edit({ key: evValue(e) })}
                  />
                </ion-item>
              </>
            )}
          </ion-list>
          {draft.kind === 'hermes' && (
            <Hint>
              パソコンで hermes
              コマンドが見つからないときは、ターミナルを開き直してください。解決しない場合は、インストール先が検索先（PATH）に含まれるか確認してください。
            </Hint>
          )}
          {!bases.length ? (
            <Hint>この種類は接続先を登録した個人用ビルドで利用できます。</Hint>
          ) : (
            <>
              {protectedId && !draft.model.trim() && (
                <>
                  <Hint>現在のIDはキーと重なるため表示できません。再入力するか、解除してください。</Hint>
                  <ion-button disabled={busy} fill="outline" onClick={() => edit({ clearId: true })}>
                    IDを解除
                  </ion-button>
                </>
              )}
              {draft.kind === 'model' && <Hint>モデル名は提供元の表記どおりに入力してください。</Hint>}
              <ion-button expand="block" disabled={busy || !bases.includes(draft.base)} onClick={save}>
                保存
              </ion-button>
            </>
          )}
          <ion-button
            expand="block"
            fill="clear"
            disabled={busy}
            onClick={() => {
              set(undefined)
              report('')
            }}
          >
            キャンセル
          </ion-button>
        </>
      ) : (
        <>
          {rows.map((row, index) => (
            <ion-list inset key={row.id}>
              <ion-item
                button
                detail
                disabled={busy}
                onClick={() => {
                  report('')
                  set({
                    kind: row.kind,
                    original: row,
                    label: unsafeModelLabel(row.label, settings) ? '' : row.label,
                    model: unsafeModelLabel(row.model, settings) ? '' : row.model,
                    base: row.endpoint.baseUrl,
                    key: '',
                  })
                }}
              >
                <ion-label class="ion-text-wrap">
                  {redact(row.label, settings)}
                  <p>
                    接続 {index + 1}　{agentTypes[row.kind]}　
                    {agentBases(row.kind).includes(row.endpoint.baseUrl) ? row.endpoint.baseUrl : '利用できない接続先'}
                  </p>
                </ion-label>
                {settings.defaultAgentId === row.id && <ion-note slot="end">既定</ion-note>}
              </ion-item>
              <ion-item button disabled={busy || !!controller.demo} onClick={(e: Event) => action(e, row, 'test')}>
                接続を確認
              </ion-item>
              {!settings.privateMode && (
                <ion-item button disabled={busy} onClick={(e: Event) => action(e, row, 'lens')}>
                  グラスにテスト送信
                </ion-item>
              )}
              {row.kind === 'openclaw' && (
                <>
                  <ion-item>
                    <ion-label class="ion-text-wrap">
                      <p>
                        操作承認には通常モードとエージェントIDが必要です。接続設定を編集して保存すると機器の鍵は消えます。登録の解除は接続先でも行ってください。
                      </p>
                      {row.device && (
                        <p style={{ overflowWrap: 'anywhere' }}>
                          接続先で許可する前に機器IDを照合してください。
                          <br />
                          {containsStoredKey(row.device.fingerprint, settings)
                            ? '機器IDに保存済みキーが含まれるため表示できません。'
                            : row.device.fingerprint}
                        </p>
                      )}
                    </ion-label>
                  </ion-item>
                  <ion-item
                    button
                    disabled={
                      busy ||
                      settings.privateMode ||
                      !row.model ||
                      (!!row.device && containsStoredKey(row.device.fingerprint, settings))
                    }
                    onClick={(e: Event) => action(e, row, 'device')}
                  >
                    {row.device ? '機器の接続を確認' : '機器の鍵を作成'}
                  </ion-item>
                </>
              )}
              <ion-item button disabled={busy} onClick={(e: Event) => action(e, row, 'select')}>
                {settings.defaultAgentId === row.id ? '既定を解除' : '既定にする'}
              </ion-item>
              {settings.defaultAgentId === row.id && row.kind !== 'model' && (
                <ion-item
                  button
                  data-testid="memory-consent"
                  disabled={busy}
                  onClick={(e: Event) => action(e, row, 'memory')}
                >
                  <ion-label class="ion-text-wrap">
                    {settings.memoryConsent ? '要約の自動共有を停止' : '要約の自動共有を設定'}
                    <p>
                      保存する会話の自動要約をこの接続先に送り、記憶を依頼します。既定の変更や接続設定の変更でオフになります。
                    </p>
                  </ion-label>
                </ion-item>
              )}
              <ion-item button disabled={busy} onClick={(e: Event) => action(e, row, 'remove')}>
                <ion-label color="danger">接続設定を削除</ion-label>
              </ion-item>
            </ion-list>
          ))}
          <ion-button
            expand="block"
            disabled={busy || rows.length >= MAX_RECORDS}
            onClick={() => {
              report('')
              set(blank('model'))
            }}
          >
            接続を追加
          </ion-button>
        </>
      )}
      {status}
    </Page>
  )
}
