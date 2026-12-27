import { useLayoutEffect, useState } from 'preact/hooks'
import { agentIssue, agentMessages, agentTypes, testAgent } from '../agent'
import { redact, type Settings } from '../config'
import { abortable } from '../llm/client'
import { manualQuestion } from '../manual'
import { agentModel, COMMAND_SUCCESS, commandError, sendCommand } from '../terminal'
import { evValue, Hint, Page } from './common'
import { EditorVoice } from './dictation'
import { useData } from './env'
import { GuideResults } from './manual'
import { useOperation } from './recap'
import { useThreads } from './threads'
export function AskDestination({ op, disabled }: { op: ReturnType<typeof useOperation>; disabled: boolean }) {
  const { settings: s } = useData()
  if (!s.agents.length && !s.askAgentId) return null
  const change = (e: Event) => {
    const id = evValue(e) || null
    if (disabled || op.busy || id === s.askAgentId) return
    return op.run(e, async (_, active) => {
      await op.env.store.update((current) => {
        if (!active() || current !== s || (id && !s.agents.some((a) => a.id === id && !agentIssue(a, s))))
          throw new Error()
        return { ...s, askAgentId: id }
      })
    })
  }
  return (
    <>
      <ion-list inset>
        <ion-item>
          <ion-select
            data-testid="ask-destination"
            label="質問の送信先"
            cancelText="キャンセル"
            okText="決定"
            value={s.askAgentId ?? ''}
            disabled={disabled || op.busy}
            onionChange={change}
          >
            <ion-select-option value="">通常のAI</ion-select-option>
            {s.agents.map((a, i) => (
              <ion-select-option key={a.id} value={a.id} disabled={!!agentIssue(a, s)}>
                接続{i + 1}　{redact(a.label, s)}
              </ion-select-option>
            ))}
          </ion-select>
        </ion-item>
      </ion-list>
      <Hint>グラスの待機画面からの質問にも使います。切り替えると入力と表示中の回答を消去します。</Hint>
    </>
  )
}
export function TerminalPage({ ask = false }: { ask?: boolean }) {
  const { settings: s } = useData()
  const op = useOperation()
  const { env, run, stop, status, report } = op
  const [listening, listen] = useState(false)
  const busy = op.busy || listening
  const { store, controller } = env
  const [id, select] = useState(ask ? s.askAgentId : s.defaultAgentId)
  const [text, edit] = useState('')
  const local = ask ? manualQuestion(text) : null
  const guideError = local === null ? null : commandError(text, s)
  const [guide, showGuide] = useState<string>()
  const [answer, show] = useState('')
  const [probe, checked] = useState<string>()
  const [approval, request] = useState<{ accept: () => void }>()
  const row = s.agents.find((a) => a.id === id)
  const issue = row ? agentIssue(row, s) : '「設定」の「エージェント接続」で接続先を登録して選んでください。'
  const commands = s.commands
  const demo = !!controller.demo
  const current = () => store.get().settings === s && !controller.demo
  const reset = () => {
    showGuide(undefined)
    report('')
    show('')
  }
  const { panel, selected } = useThreads(s, row, op, busy, () => {
    reset()
    edit('')
  })
  useLayoutEffect(() => {
    checked(undefined)
    show('')
    report('')
    if (commandError(text, s)) edit('')
    request(undefined)
    return stop
  }, [s])
  const update = (e: Event, remove?: number) =>
    run(e, async (signal, active) => {
      if (!current()) return
      if (remove === undefined) {
        const error = commandError(text, s)
        if (error) return report(error)
        if (s.privateMode || commands.length >= 20 || commands.includes(text))
          return report('登録できません。重複や件数を確認してください。')
      } else if (
        !(await env.overlays.confirm({
          signal,
          header: '登録した指示を削除しますか？',
          message: '端末に保存した指示を削除します。',
          confirm: '削除する',
          destructive: true,
        }))
      )
        return
      await store.update((saved: Settings) => {
        if (!active() || saved !== s || !current()) throw new Error()
        return { ...s, commands: remove === undefined ? [...commands, text] : commands.filter((_, i) => i !== remove) }
      })
    })
  const check = (e: Event) =>
    run(e, async (signal, active) => {
      if (!row || !current()) return
      checked(undefined)
      const result = await testAgent(s, row.id, signal)
      if (active() && current()) checked(result)
    })
  const review = (e: Event, body: string) =>
    run(e, async (signal, active) => {
      show('')
      if (!row || !current()) return
      const error = issue ?? commandError(body, s)
      if (error) return report(error)
      edit(body)
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(60000)])
      try {
        await abortable(new Promise<void>((accept) => request({ accept })), deadline)
      } catch {
        return report('送信しませんでした。')
      } finally {
        request(undefined)
      }
      if (deadline.aborted || !active() || !current()) return report('送信しませんでした。')
      checked(undefined)
      report('回答を待っています。受信を止めても接続先の処理は続く場合があります。')
      let reply = ''
      const result = await sendCommand(
        store.db,
        s,
        row,
        body,
        signal,
        () => active() && current(),
        (value) => {
          reply = value
          show(value)
        },
        fetch,
        Date.now,
        undefined,
        selected,
      )
      if (!current()) return
      if (result !== COMMAND_SUCCESS || !active() || s.privateMode) return report(result)
      report(
        result +
          (controller.showAgentAnswer?.(s, row.id, reply)
            ? 'グラスに表示を依頼しました。'
            : 'スマホだけに表示します。'),
      )
    })
  if (demo)
    return (
      <Page back title="ターミナル">
        <Hint>デモでは指示を送信できません。</Hint>
      </Page>
    )
  return (
    <Page back title={ask ? 'AIとチャット' : 'ターミナル'}>
      {ask && <AskDestination op={op} disabled={listening} />}
      <ion-list inset>
        {!ask && (
          <ion-item>
            <ion-select
              cancelText="キャンセル"
              okText="決定"
              label="接続先"
              value={id ?? ''}
              disabled={busy || !s.agents.length}
              onionChange={(e: Event) => {
                if (!busy) {
                  select(evValue(e))
                  reset()
                  checked(undefined)
                }
              }}
            >
              {s.agents.map((a) => (
                <ion-select-option key={a.id} value={a.id}>
                  {redact(a.label, s)}
                </ion-select-option>
              ))}
            </ion-select>
          </ion-item>
        )}
        {row && !issue && (
          <ion-item>
            <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
              {agentTypes[row.kind]}　{agentModel(row)}
              <p>{row.endpoint.baseUrl}</p>
            </ion-label>
          </ion-item>
        )}
      </ion-list>
      {issue ? (
        <Hint>{issue}</Hint>
      ) : (
        !approval && (
          <>
            <ion-button fill="clear" disabled={busy} onClick={check}>
              接続を確認
            </ion-button>
            <ion-badge color={!probe ? 'medium' : probe === agentMessages.ok ? 'success' : 'warning'}>
              {!probe ? '未確認' : probe === agentMessages.ok ? '一覧取得済み' : '確認できません'}
            </ion-badge>
            {probe && <Hint>{probe}</Hint>}
          </>
        )
      )}
      {panel}
      {approval ? (
        <ion-list inset>
          <ion-list-header>送信する指示</ion-list-header>
          <ion-item>
            <ion-label class="ion-text-wrap">
              <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</div>
              <p>
                接続先で記録、課金、操作の実行が行われる場合があります。送信後は受信を止めても実行を取り消せません。60秒以内に確認してください。
              </p>
              {!s.privateMode && <p>回答は待機中のグラスにも表示します。</p>}
              <ion-button expand="block" onClick={() => approval.accept()}>
                この内容で送信
              </ion-button>
            </ion-label>
          </ion-item>
        </ion-list>
      ) : (
        <>
          <ion-list inset>
            <ion-item>
              <ion-textarea
                label={ask ? '質問' : '指示'}
                labelPlacement="stacked"
                autoGrow
                rows={3}
                value={text}
                disabled={busy}
                onionInput={(e: Event) => {
                  if (!busy) {
                    edit(evValue(e))
                    reset()
                  }
                }}
              />
            </ion-item>
          </ion-list>
          {ask && (
            <EditorVoice
              listening={listen}
              playing={false}
              disabled={op.busy}
              useText={(v) => {
                edit(v)
                reset()
              }}
            />
          )}
          {local !== null ? (
            <>
              <Hint>端末内で確認します。エージェントには送りません。</Hint>
              <ion-button expand="block" disabled={busy || !!guideError} onClick={() => showGuide(local)}>
                使い方を表示
              </ion-button>
              {guideError ? <Hint>{guideError}</Hint> : guide === local && <GuideResults query={local} />}
            </>
          ) : (
            <>
              <Hint>入力した指示だけを送ります。返信は保存しません。送信先の操作や権限を確認してください。</Hint>
              <ion-button expand="block" disabled={busy || !!issue} onClick={(e: Event) => review(e, text)}>
                送信内容を確認
              </ion-button>
            </>
          )}
        </>
      )}
      {status}
      {answer && (
        <ion-list inset>
          <ion-item>
            <ion-label class="ion-text-wrap">
              <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{redact(answer, s)}</div>
            </ion-label>
          </ion-item>
        </ion-list>
      )}
      {!ask && !approval && (
        <>
          {s.privateMode ? (
            <Hint>プライベートモードでは指示を登録できません。</Hint>
          ) : (
            <ion-button fill="clear" disabled={busy || commands.length >= 20} onClick={(e: Event) => update(e)}>
              指示を登録（{commands.length}/20）
            </ion-button>
          )}
          {commands.length > 0 && (
            <ion-list inset>
              <ion-list-header>登録した指示</ion-list-header>
              {commands.map((body, index) => (
                <ion-item key={index}>
                  <ion-button fill="clear" disabled={busy || !!issue} onClick={(e: Event) => review(e, body)}>
                    確認
                  </ion-button>
                  <ion-label class="ion-text-wrap" style={{ overflowWrap: 'anywhere' }}>
                    {redact(body, s)}
                  </ion-label>
                  <ion-button
                    slot="end"
                    color="danger"
                    fill="clear"
                    disabled={busy}
                    onClick={(e: Event) => update(e, index)}
                  >
                    削除
                  </ion-button>
                </ion-item>
              ))}
            </ion-list>
          )}
        </>
      )}
    </Page>
  )
}
