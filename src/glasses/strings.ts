import { getAdvW } from '@evenrealities/pretext'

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
  startHint: `${G.tap} 開始　${G.up}${G.down} モード切替　${G.doubleTap} 終了`,
  hintCard: [
    'AIに答えを出してもらう3つの方法',
    '1　質問を声に出して、少し待つ',
    `2　${G.up} で操作メニュー → 直前の質問に答える`,
    '3　スマホの操作ボタンを押す',
    '',
    `${G.tap} 閉じる`,
  ].join('\n'),
  endMinutesWarning: '残りの議事録は作成されません',
  endMinutesUnblocked: '議事録の停止が解除されました',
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
  menuSummary: '要約',
  menuPause: '一時停止',
  menuEnd: 'セッション終了',
  lensCuePause: 'キューを10分止める',
  lensCueQuiet: 'キューを控えめ表示にする',
  lensCueOff: 'キューをオフにする',
  lensCueOn: 'キューを再開する',
  lensSttRetry: '音声認識に再接続',
  categorySeparator: '／',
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

/** Quick action whose menu text is spelled out (SPEC §5.4 default "直前の質問に答える"). */
export const MENU_TEXT_BY_ACTION_ID: Readonly<Record<string, string>> = {
  'qa-answer': LENS_TEXT.menuAnswerLast,
}
