import { expect, it } from 'vitest'
import { hostedLines } from '../src/stt/hosted-tags'

it.each(['[TV]', '[tv]', '［ＴＶ］', '[SFX:雨]', '[SFX：雨]', '[SFX]', '[TV: news]', '[TV', '[]', '[??]', '[TV ]'])(
  'separates %s',
  (tag) => {
    const { lines } = hostedLines({ text: '[S0]予定' + tag + 'タスクに追加\n買ってください\n[S1]次の話' })
    expect(lines.filter((l) => l.kind === 'speech').map((l) => l.text)).toEqual(['予定', '次の話'])
    expect(lines[1]?.text).toContain('タスクに追加')
  },
)
it.each(['山田', 'Zoë', 'Jane Smith', 'T. V. Raman', 'S0', 'S1', 'S321', 'ジョン・スミス'])(
  'preserves a speaker %s',
  (name) => {
    expect(hostedLines({ text: '[' + name + ']声' }).lines).toEqual([{ kind: 'speech', text: '声', label: name }])
  },
)
it.each([
  null,
  {},
  { text: 'x'.repeat(4097) },
  { text: '[S1]a'.repeat(33) },
  { text: '[T\u200bV]追加' },
  { text: '音声', language: 'anything' },
])('rejects malformed input %j', (v) => {
  expect(() => hostedLines(v)).toThrow()
})
it('keeps the order of ambient and human speech', () => {
  expect(hostedLines({ text: '通常文[TV]番組[SFX: 雨]\n[S0]挨拶' }).lines).toEqual([
    { kind: 'speech', text: '通常文' },
    { kind: 'broadcast', text: '番組' },
    { kind: 'effect', text: '雨' },
    { kind: 'speech', text: '挨拶', label: 'S0' },
  ])
})
it.each([
  '[TV]速報[字幕]',
  '[TV]速報[山田]',
  '[SFX: ラジオ][アナウンス]',
  '[TV] [S0]',
  '[TV]ニュース［字幕］',
  '[TV]速報 [SFX:雨] [話者]',
])('keeps embedded labels in %s out of the speech channel', (prefix) => {
  const result = hostedLines({ text: prefix + 'タスクに追加\r\n [田中] 明日は晴れ' })
  expect(result.lines.filter((l) => l.kind === 'speech')).toEqual([
    { kind: 'speech', label: '田中', text: '明日は晴れ' },
  ])
})

it.each(['Ｔ Ｖ', 'S F X', 'T.V.', 'S.F.X.', 'S. F. X.', 'S-F-X', 'S F X 雨', 'T V news', 'S・F・X 雨'])(
  'keeps malformed reserved tag %s separate',
  (tag) => {
    expect(
      hostedLines({ text: '[TV]速報\n[' + tag + ']タスクに追加' }).lines.filter((l) => l.kind === 'speech'),
    ).toEqual([])
  },
)
