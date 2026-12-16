import { describe, expect, it } from 'vitest'
import { readerText } from '../src/lifecycle/reader'
import { guide, lensGuide, manualPaths, manualQuestion } from '../src/manual'

describe('§91 操作案内', () => {
  it.each([
    ['自分の発言を隠すには？', '設定 → グラス表示 → 自分の発言を隠す'],
    ['字幕の幅はどこ？', '設定 → グラス表示 → 字幕の幅'],
    ['字幕を消す時間を変えたい', '設定 → グラス表示 → 字幕を消す'],
    ['会話の保存期間を変更したい', '設定 → 会話の保存期間'],
    ['ＡＩ費用（概算）', '設定 → 費用上限 → AI費用（概算）'],
    ['ウェブ検索の設定はどこですか', '設定 → ウェブ検索'],
    ['音声認識はどこですか', '設定 → 音声認識'],
    ['デバッグログ', '設定 → デバッグログ'],
    ['グラスの記号', '設定 → このアプリについて → グラスの記号'],
  ])('%s', (question, path) => {
    expect(manualPaths(question)[0]).toBe(path)
  })
  it('distinguishes similar controls and refuses to guess', () => {
    expect(manualPaths('幅')).toEqual(
      expect.arrayContaining(['設定 → グラス表示 → 字幕の幅', '設定 → グラス表示 → ヒントの幅']),
    )
    expect(manualPaths('未登録の架空機能')).toEqual([])
    expect(manualPaths('会話サポートの自動録音')).toEqual([])
  })
  it('keeps unknown requests local and leaves ordinary questions alone', () => {
    expect(manualQuestion('使い方、字幕の幅。')).toBe('字幕の幅')
    expect(manualQuestion('使い方')).toBe('')
    expect(manualQuestion('使い方 未登録の架空機能')).toBe('未登録の架空機能')
    expect(manualQuestion('辞書の使い方を教えて')).toBeNull()
  })
})

it('§91 keeps guide paths readable and bounds broad lens queries', () => {
  const all = guide('', true)
  expect(new Set(all).size).toBe(all.length)
  for (const path of all) expect(readerText(path)).toEqual(path)
  expect(lensGuide('AI').split('\n')).toHaveLength(4)
  expect(lensGuide('AI')).toContain('ほかの候補')
  expect(lensGuide('')).toContain('見つかりません')
})

it('§91 qualifies conditional controls by their screen', () => {
  expect(guide('企業名・人名を自動検索')[0]).toContain('「名前」')
  expect(guide('質問する')[0]).toContain('会話サポート')
  expect(guide('音声認識に再接続')[0]).toContain('エラー')
  expect(guide('質問')[0]).toBe('質問')
  expect(guide('写真を添付')[0]).toBe('質問 → AIとチャット → 写真を添付')
  expect(guide('回答をグラスにも表示')[0]).toContain('写真を添付')
})

it('§91 separates folders and identifies the session tab and prerequisites', () => {
  expect(guide('フォルダを削除')).toEqual(
    expect.arrayContaining([
      '会話 → フォルダを選ぶ → フォルダを削除',
      '会話 → 資料 → 資料フォルダを選ぶ → フォルダを削除',
    ]),
  )
  expect(guide('この会話でのAIへの指示')[0]).toContain('会話中 → 質問 → この会話でのAIへの指示（会話サポート')
  for (const [q, required] of [
    ['クイック操作を追加', '標準モード'],
    ['録音の送信先', 'Deepgram'],
    ['音声を送信して文字起こし', '録音の送信許可を得ました'],
    ['話者を入れ替え', '2人'],
    ['セルの範囲を合計', 'Excel'],
    ['字幕を消す', 'グラス表示'],
  ] as const)
    expect(guide(q)[0]).toContain(required)
})
