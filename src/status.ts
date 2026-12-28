/**
 * Status arbitration for the single status line.
 *
 * Each source keeps its own latest status. The shown status is chosen by severity first
 * (error > warn > info), then by source priority (mic > stt > settings > display > db > llm). A source's
 * error stays until that same source reports something else, so a streaming AI answer can
 * never hide a recognition or permission failure.
 */
export type StatusSource = 'mic' | 'stt' | 'settings' | 'display' | 'db' | 'llm' | 'translation'
export type Severity = 'info' | 'warn' | 'error'

export interface Status {
  readonly severity: Severity
  /** Short, user-facing. Never a key or URL. */
  readonly text: string
}

export type StatusBoard = Readonly<Partial<Record<StatusSource, Status>>>

const SEVERITY_RANK: Record<Severity, number> = { error: 3, warn: 2, info: 1 }
const SOURCE_RANK: Record<StatusSource, number> = {
  mic: 6,
  stt: 5,
  settings: 4,
  display: 3,
  db: 2,
  llm: 1,
  translation: 0,
}

/** Pure: returns a new board with `source` set (or cleared when status is null). */
export function report(board: StatusBoard, source: StatusSource, status: Status | null): StatusBoard {
  const next: Partial<Record<StatusSource, Status>> = { ...board }
  if (status === null) delete next[source]
  else next[source] = status
  return next
}

/** Pure: the one status to show, or null when nothing is reported. */
export function pickStatus(
  board: StatusBoard,
  saveIncomplete = false,
): { readonly source: StatusSource; readonly status: Status } | null {
  let best: { source: StatusSource; status: Status } | null = null
  for (const source of Object.keys(board) as StatusSource[]) {
    const status = board[source]
    if (!status) continue
    if (
      best === null ||
      SEVERITY_RANK[status.severity] > SEVERITY_RANK[best.status.severity] ||
      (SEVERITY_RANK[status.severity] === SEVERITY_RANK[best.status.severity] &&
        SOURCE_RANK[source] > SOURCE_RANK[best.source])
    ) {
      best = { source, status }
    }
  }
  // A known omission stays visible without replacing recognition progress or other warnings.
  if (saveIncomplete) {
    if (best?.source === 'db')
      return { source: 'db', status: { severity: 'error', text: STATUS_TEXT.saveFailedIncomplete } }
    if (!best || best.status.severity === 'info') {
      const text = best ? `${best.status.text}　▲ 一部保存できず` : STATUS_TEXT.saveIncomplete
      return { source: 'db', status: { severity: 'warn', text } }
    }
  }
  return best
}

/**
 * Every fixed text the status line can show. Each must fit ONE line of the STATUS region
 * (checked in test/status.test.ts with the firmware font metrics). Details that do not fit
 * (what to check, which setting) go to the phone UI, not the glasses.
 */
export const STATUS_TEXT = {
  draftBusy: '下書きを作成中',
  draftListening: '● 認識中　下書きを作成中',
  draftFailed: '▲ 下書き失敗 スマホで確認',
  draftStopped: '下書き作成を中止',
  draftRefused: '下書き作成不可 スマホで確認',
  draftEdited: '編集済み スマホで作り直し',
  draftReady: '仮の下書き スマホで確認',
  privateIdle: 'プライベート　保存しません',
  privateLive: '● 認識中　保存しません',
  listening: '● 認識中',
  dictating: '音声入力中 会話記録を中断',
  connecting: '… 認識に接続中',
  reconnecting: '… 認識 再接続中',
  /** STT recovery after a server-side failure (Deepgram 5xx / WS 1011–1014; SPEC §5.8). */
  sttService: '▲ 音声認識サービス障害',
  sttStorage: '▲ 利用回数の保存失敗',
  sttQuota: '▲ 音声認識の利用上限',
  fallbackKey: '端末内認識　外部キー確認',
  fallbackQuota: '端末内認識　外部上限',
  fallbackConfig: '端末内認識　外部設定確認',
  fallbackLoading: '… 端末内認識の準備中',
  fallbackActive: '端末内認識中　再接続中',
  fallbackRetry: '端末内認識中　外部停止',
  fallbackReturn: '… 外部の認識に復帰中',
  fallbackLost: '▲ 音声の一部が欠落',
  localSpeech: '▲ 端末内認識失敗　再試行',
  sttStartFailed: '▲ 音声認識を開始できません',
  scriptRetry: '▲ 認識できず スマホで再試行',
  sttGaveUp: '▲ 認識できず 長押しで再試行',
  /** Paused session; the paused lens screen resumes by CLICK (SPEC §5.4, §5.8). */
  micOff: '■ マイク停止中 タップで再開',
  micError: '▲ マイクを開けません',
  micPageMissing: '▲ 画面が出ず マイク停止',
  micCloseError: '▲ マイクを閉じられません',
  /** No session (after End / 動作チェック) and the mic close never confirmed: Start CLICK retries the close (SPEC §17.3). */
  micCloseRetry: '▲ マイク閉じ失敗 タップで再試行',
  noAudio: '▲ 音声が届いていません',
  settingsMissing: '▲ 設定が未完了（スマホで設定）',
  startupFailed: '▲ 読込失敗 スマホで再試行',
  deletionPending: '▲ 削除未完了 スマホで確認',
  keyNeeded: '▲ キーを入れ直してください',
  /** Key/config block of one non-cue use (SPEC §6, §8.1); live hints keep running. */
  settingsMissingSummary: '▲ 要約のAI 設定が未完了',
  keyNeededSummary: '▲ 要約のAI キーを入れ直して',
  settingsMissingActions: '▲ アクションのAI 設定が未完了',
  keyNeededActions: '▲ アクションのAI キーを入れ直して',
  llmAnswering: '… AI 回答中',
  llmError: '▲ AI 失敗 次の発言で再試行',
  minutesBlocked: '▲ 議事録停止 AI設定を確認',
  minutesContextLost: '▲ 議事録停止 古い文脈を破棄',
  minutesAiFailed: '▲ AI失敗 議事録停止',
  /** A lens write failed twice (SPEC §5.6); the renderer keeps retrying with later content. */
  lensWriteFailed: '▲ グラス表示の更新に失敗',
  /** Session or daily LLM call cap reached (SPEC §6 caps); cues stop, captions continue. */
  llmCap: '▲ AI 上限到達 字幕は継続',
  /** No AI request without valid session and daily usage where required. */
  usageFailed: '▲ AI利用回数を記録できません',
  /** Summary requests failed; oldest context dropped at the 3000-char hard cap (SPEC §6). */
  llmContextLost: '▲ AI 古い文脈を破棄',
  /** A session write failed (SPEC §10). Keep the warning through any outstanding retry. */
  saveFailed: '▲ 会話の保存に失敗',
  saveFailedIncomplete: '▲ 保存失敗 一部は残りません',
  saveIncomplete: '▲ 会話の一部を保存できず',
  lastSaveIncomplete: '▲ 前の会話 一部を保存できず',
  liveTranslationClock: '▲ 翻訳停止 時計を確認',
  liveTranslationUsage: '▲ 翻訳 回数を記録できません',
  liveTranslationAuth: '▲ 翻訳 認証失敗 スマホで確認',
  liveTranslationQuota: '▲ 翻訳 利用枠を確認',
  liveTranslationConfig: '▲ 翻訳の設定を確認',
  liveTranslationKey: '▲ 翻訳のキーを再設定',
  liveTranslationFailure: '▲ 翻訳失敗 次の発言で再試行',
  /** Translation mode (SPEC §16): daily call cap reached; recognition continues, no translation. */
  llmCapTranslate: '▲ AI 上限到達 翻訳停止',
  llmRateTranslate: '▲ 利用制限 翻訳を30秒休止',
  llmAuthTranslate: '▲ 認証失敗 スマホで確認',
  llmQuotaTranslate: '▲ 利用制限 スマホで確認',
  /** Translation mode (SPEC §16.1): backlog over MAX_QUEUED, oldest waiting units skipped. */
  llmBehind: '▲ 翻訳が追いつかず一部省略',
  /** Translation mode (SPEC §16.3): no Even bridge (opened outside the Even app). */
  noBridge: '▲ グラス未接続',
} as const

/** Exclusive use (SPEC §17.3): start refusals (phone toast; glasses status, see `glassesRefusal`). */
export const REFUSAL = {
  enrollment: '声を登録中',
  session: '会話セッション中は翻訳を開始できません（終了してから開始してください）',
  translating: '翻訳中は開始できません（翻訳を停止してから開始してください）',
  selfCheck: '動作チェック中は開始できません',
  aiSaving: '会話設定を保存中です（保存後にもう一度お試しください）',
  micSaving: 'マイク設定を保存中です（保存後にもう一度お試しください）',
  /** Main's mic close (after End / 動作チェック) never confirmed: capture may still be open. */
  micClose: 'マイクを閉じられていません（ホームの再試行で閉じてから開始してください）',
  restoring: '復元中です',
  privacySaving: '保存設定を変更中です',
  playback: '回答の読み上げ中です',
  dictation: 'チャットの音声入力中です',
  handoff: '他のアプリに引き渡し中です',
  /** データ削除 in progress (SPEC §11): no start may create a row it would erase. */
  deleting: 'データを削除中は開始できません',
} as const

/** One status line on the glasses: the refusal without its parenthesised advice. */
export function glassesRefusal(text: string): string {
  return `▲ ${text.split('（')[0]}`
}
