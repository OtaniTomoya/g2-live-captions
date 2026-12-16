import { containsCredential, llmForUse, originOf, unsafeModelLabel } from '../config'
import { folderData } from '../folder-overview'
import { Hint, Page, WarnCard } from './common'
import { useData } from './env'
import { fmtDateTime, recapLabels, uncitedTimes } from './format'
import { useRecords } from './people'
import { useOperation } from './recap'

export function FolderOverview({ id, open }: { id: string; open: (id: string, focus: number) => void }) {
  const op = useOperation()
  const { settings } = useData()
  const { value: data, notice } = useRecords(() => folderData(op.env.store.db, id))
  const provider = llmForUse(settings, 'summary')
  const destination = provider ? originOf(provider.endpoint.baseUrl) + '　' + provider.model : ''
  const safe = !!destination && !unsafeModelLabel(destination, settings)
  const saved = data?.overview
  const segments = new Map(data?.segments.map((s) => [s.id, s]))
  const sessions = new Map(data?.rows.map((s) => [s.id, s]))
  return (
    <Page title="フォルダの概要" back={true}>
      {notice}
      {data === null && <Hint>フォルダが見つかりません。会話の一覧に戻ってください。</Hint>}
      {data && (
        <>
          <ion-list inset={true}>
            <ion-item>
              <ion-label class="ion-text-wrap">
                <h2>{data.folder.name}</h2>
                <p>
                  会話{data.rows.length}件・発言{data.segments.length}件
                </p>
              </ion-label>
            </ion-item>
          </ion-list>
          {data.rows.length === 0 ? (
            <Hint>会話をフォルダに移すと概要を作成できます。</Hint>
          ) : data.invalid.length ? (
            <>
              <WarnCard>長すぎる発言や空の発言があります。会話を開いて発言を訂正してください。</WarnCard>
              {data.invalid.map((segment) => (
                <ion-item
                  button={true}
                  data-testid="overview-invalid"
                  onClick={() => open(segment.sessionId, segment.id!)}
                >
                  <ion-label class="ion-text-wrap">
                    {fmtDateTime(segment.at)}　
                    {sessions.get(segment.sessionId)?.title || sessions.get(segment.sessionId)?.modeName}
                  </ion-label>
                </ion-item>
              ))}
            </>
          ) : data.missing ? (
            <WarnCard>発言のない会話が{data.missing}件あります。別のフォルダに移してからお試しください。</WarnCard>
          ) : (
            <>
              <Hint>
                絞り込みに関係なく、フォルダ内の全会話の訂正後の発言を議事録用のAIに送ります。発言に含まれる個人情報も送られます。AIを最大
                {data.calls}回利用し、料金がかかる場合があります。
              </Hint>
              <Hint>
                {!op.ready ? (
                  op.info
                ) : !safe ? (
                  '議事録用のAIの設定を確認してください。'
                ) : (
                  <>
                    送信先　<span style={{ overflowWrap: 'anywhere' }}>{destination}</span>
                  </>
                )}
              </Hint>
              <Hint>
                概要はこの端末に1件保存し、更新が成功すると置き換えます。会話を移動・削除・訂正した場合や、保存期間が過ぎて会話が削除された場合は概要も消えます。
              </Hint>
              <ion-button
                expand="block"
                data-testid="overview-update"
                disabled={op.busy || !op.ready || !safe}
                onClick={(e: Event) => void op.generate(e, data.request)}
              >
                {saved ? '概要を更新' : '概要を作成'}
              </ion-button>
            </>
          )}
          {op.status}
          {(data.interrupted || data.incomplete) && (
            <WarnCard>
              記録に抜けがあるため、内容を確認してください。
              {data.rows
                .filter((row) => row.gaps.length || row.saveIncomplete)
                .map((row) => (
                  <div key={row.id} data-testid="overview-gap" style={{ overflowWrap: 'anywhere' }}>
                    {fmtDateTime(row.startedAt)}　{row.title || row.modeName}
                    {row.saveIncomplete && <div>保存に欠落があります。</div>}
                    {row.gaps.length > 0 && <div>録音の中断　{uncitedTimes(row.gaps)}</div>}
                  </div>
                ))}
            </WarnCard>
          )}
          {saved &&
            (saved.points.some(
              (p) =>
                containsCredential(p.text, settings) || p.sources.some((s) => containsCredential(s.quote, settings)),
            ) ? (
              <WarnCard>キーが含まれる可能性があるため概要を表示できません。</WarnCard>
            ) : (
              <>
                <Hint>
                  {fmtDateTime(saved.at)}{' '}
                  作成。AIの出力には誤りが含まれる場合があります。引用を押すと元の会話を開けます。
                </Hint>
                {saved.uncited.length > 0 && (
                  <Hint>
                    引用がない区間（最初と最後の発言開始日時）
                    {saved.uncited.map((range) => {
                      const row = sessions.get(range.sessionId)
                      return (
                        <div>
                          {row?.title || row?.modeName}　{uncitedTimes([range])}
                        </div>
                      )
                    })}
                  </Hint>
                )}
                {saved.points.map((point) => (
                  <ion-list inset={true}>
                    <ion-item>
                      <ion-label class="ion-text-wrap">
                        <h3>{recapLabels[point.kind]}</h3>
                        <p>{point.text}</p>
                      </ion-label>
                    </ion-item>
                    {point.sources.map((source) => {
                      const segment = segments.get(source.id)
                      const row = segment && sessions.get(segment.sessionId)
                      if (!row || !segment) return <Hint>引用元が見つかりません。</Hint>
                      return (
                        <ion-item
                          button={true}
                          detail={true}
                          data-testid="overview-source"
                          disabled={op.busy}
                          onClick={() => open(row.id, source.id)}
                        >
                          <ion-label class="ion-text-wrap">
                            <p>
                              {fmtDateTime(segment.at)}　{row.title || row.modeName}
                            </p>
                            「{source.quote}」
                          </ion-label>
                        </ion-item>
                      )
                    })}
                  </ion-list>
                ))}
              </>
            ))}
        </>
      )}
    </Page>
  )
}
