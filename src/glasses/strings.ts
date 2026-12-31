import { getAdvW } from '@evenrealities/pretext'
import type { HubTool } from '../config'
import { CAPTIONS_ONLY_DETAIL } from '../modes'

/**
 * Every fixed lens string (SPEC §5.1, §5.3 "all fixed strings centralized"). Own wording.
 * test/strings.test.ts checks glyph advance > 0 and that each fits the box it is drawn in.
 */

function hasGlyph(s: string): boolean {
  return Array.from(s).every((c) => getAdvW(c.codePointAt(0) as number) > 0)
}
/** Hint glyphs (SPEC §5.1, I-024) with ASCII fallbacks if the firmware font ever lacks one. */
function glyph(primary: string, fallback: string): string {
  return hasGlyph(primary) ? primary : fallback
}
export const GLYPH = {
  tap: glyph('・', '.'),
  doubleTap: glyph('‥', ':'),
  up: glyph('∧', '^'),
  down: glyph('∨', 'v'),
} as const

const G = GLYPH

export const LENS_TEXT = {
  startHint: `${G.tap} 開始　${G.up}${G.down} モード　長押し 保存会話　${G.doubleTap} 終了`,
  hintCard: [
    '標準の「会話」でAIに聞く3つの方法',
    '1　質問を声に出して、少し待つ',
    `2　${G.up} で操作メニュー → 直前の質問に答える`,
    '3　スマホの操作ボタンを押す',
    '',
    `${G.tap} 閉じる`,
  ].join('\n'),
  endMinutesWarning: '残りの議事録は作成されません',
  endMinutesLimited: '議事録への追加は直近3,000字まで',
  endMinutesChanged: '議事録の状態が変わりました',
  endRecheck: `${G.doubleTap} 終了の確認へ　${G.tap} 戻る`,
  endConfirm: `終了しますか　${G.doubleTap} もう一度で終了　${G.tap} 戻る`,
  paused: `一時停止中\n${G.tap} 再開　${G.doubleTap} 終了`,
  historyEmpty: 'このセッションのキューはまだありません',
  historyHint: `${G.up} 新しい　${G.down} 古い　${G.tap} 戻る`,
  prepNext: `${G.tap} 次へ　${G.doubleTap} 戻る`,
  prepLast: `${G.tap} 戻る`,
  menuAnswerLast: '直前の質問に答える',
  menuPrepNote: '準備メモ',
  menuMinutes: '議事録',
  minutesEmpty: 'まだ議事録はありません',
  minutesHint: 'スクロールで前後',
  minutesTopic: '話題',
  minutesQuestion: '質問',
  minutesAnswer: '答え',
  minutesUnanswered: '未回答',
  minutesTodo: '決定',
  menuDraft: 'フォローアップの下書き',
  menuSummary: '要約',
  menuPause: '一時停止',
  menuEnd: 'セッション終了',
  lensCuePause: 'キューを10分止める',
  lensCueQuiet: 'キューを控えめ表示にする',
  lensCueOff: 'キューをオフにする',
  lensCueOn: 'キューを再開する',
  hideTranslation: '翻訳を隠す',
  showTranslation: '翻訳を表示',
  lensType: '文字入力',
  lensSttRetry: '音声認識に再接続',
  categorySeparator: '／',
  autoMemory: '要約自動送信',
  namedSearch: '名前を自動検索',
  namedPhoto: '名前を自動検索 Wikimedia写真',
  captionsOnlyDetail: CAPTIONS_ONLY_DETAIL,
  translateTitle: '翻訳',
  translateDesc: '外国語→日本語　日本語→英語',
  translateStartHint: `${G.tap} 開始　${G.doubleTap} 終了`,
  translateRunHint: `翻訳中　${G.doubleTap} 停止　長押し 再接続`,
  translateWaiting: '…',
  translateCloseError: 'マイクを閉じられませんでした',
  translateCloseRetry: `${G.tap} 再試行`,
} as const

/** Quick-action label on the lens and in history: `［ラベル］` (SPEC §5.3, §6). */
export function bracketLabel(label: string): string {
  return `［${label}］`
}

/** Shown on the trigger line of the next cue when older queued cues were dropped (SPEC §5.3). */
export function droppedText(count: number): string {
  return `${count}件省略`
}

export const READER = {
  busy: '会話の開始準備中です',
  connecting: 'グラス接続中です',
  parts: ['要約', '要点', 'やること', 'キュー', '文字起こし'],
  list: '保存した会話',
  choose: '上下で選択　タップで開く　2回で戻る',
  back: '2回で戻る',
  empty: '保存した会話がありません',
  missing: '会話が見つかりません',
  failed: '読込失敗　タップで再試行',
  loading: '読込中',
  none: '記録なし',
  omitted: 'リンクなどを省略しました',
  partial: '保存一部欠落',
  limited: '議事録一部欠落',
  gap: '中断あり',
  uncited: '一部引用なし',
  old: '（編集前）',
  ai: 'AI案　',
} as const

export const toolLabels: Record<HubTool, string> = {
  calendar: '予定',
  record: '会話を選ぶ',
  captions: '字幕のみ',
  present: '発表（台本）',
  reader: '保存した会話',
  vault: '保管庫',
  inbox: '受信箱',
  tasks: 'やること',
  terminal: 'ターミナル',
  type: '質問（文字）',
  ask: '質問（音声）',
  translate: '翻訳',
}
export const HUB = {
  weather: '天気・出典 Open-Meteo ↗',
  wake: 'タップで表示',
  exiting: '終了を確認中',
  suspended: 'アプリを開いてください',
  backHint: `${G.tap} 開始　${G.up}${G.down} モード　長押し 保存会話　${G.doubleTap} 戻る`,
  failed: '読込失敗',
  count: '未完了 ',
  retry: '読み込めません。タップで再試行',
  empty: '未完了のやることはありません',
  loading: '読み込み中',
  urgent: '緊急　',
  undated: '期限なし',
  tasks: toolLabels.tasks,
} as const

export const SCRIPT = {
  empty: 'スマホの「発表」で台本を保存してください',
  loading: '台本を準備中',
  error: '台本を表示できません',
  exit: '長押しで終了',
  reading: '台本',
  paused: '停止中',
  pause: 'タップで停止',
  resume: 'タップで再開',
}

export const AUDIENCE = {
  empty: '質問はありません',
  closing: '受付を終了しますか？',
  closed: '受付終了',
  stale: '質問を更新できません',
  removed: 'この質問は終了しました',
  hidden: '表示できません',
  votes: '票',
  answer: 'タップで回答済み',
  open: '質問受付中',
  confirm: '再度ダブルタップで終了',
  busy: '処理中',
  back: '長押しで戻る',
  refresh: 'スマホで更新',
  next: 'タップで次へ',
  failed: '操作失敗　再試行',
} as const
