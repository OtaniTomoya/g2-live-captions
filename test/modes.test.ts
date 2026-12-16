import { describe, expect, it } from 'vitest'
import {
  allModes,
  BUILTIN_MODES,
  CAPTIONS_ONLY,
  CAPTIONS_ONLY_ID,
  groupModes,
  hasEnabledCues,
  MODE_NAME_MAX,
  ModeSchema,
  newCustomMode,
  startOrder,
} from '../src/modes'

describe('modes', () => {
  it('built-ins are schema-valid with unique ids and orders', () => {
    for (const m of [...BUILTIN_MODES, CAPTIONS_ONLY]) expect(ModeSchema.parse(m)).toEqual(m)
    const ids = BUILTIN_MODES.map((m) => m.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(new Set(BUILTIN_MODES.map((m) => m.order)).size).toBe(BUILTIN_MODES.length)
  })
  it('built-in names: 会話 傾聴 講義 討論 (+ 字幕のみ)', () => {
    expect(BUILTIN_MODES.map((m) => m.name)).toEqual(['会話', '傾聴', '講義', '討論'])
    expect(CAPTIONS_ONLY.name).toBe('字幕のみ')
  })
  it('captions-only has no AI and is noSave', () => {
    expect(hasEnabledCues(CAPTIONS_ONLY)).toBe(false)
    expect(CAPTIONS_ONLY.noSave).toBe(true)
  })
  it('mode name limit is 16 chars', () => {
    const m = newCustomMode('c', 9)
    expect(ModeSchema.safeParse({ ...m, name: 'あ'.repeat(MODE_NAME_MAX) }).success).toBe(true)
    expect(ModeSchema.safeParse({ ...m, name: 'あ'.repeat(MODE_NAME_MAX + 1) }).success).toBe(false)
    expect(ModeSchema.safeParse({ ...m, name: '   ' }).success).toBe(false)
  })
  it('a mode with every cue type off has no AI work', () => {
    const m = newCustomMode('c', 9)
    const off = {
      ...m,
      cueTypes: Object.fromEntries(Object.keys(m.cueTypes).map((k) => [k, false])) as typeof m.cueTypes,
    }
    expect(hasEnabledCues(off)).toBe(false)
    expect(hasEnabledCues(m)).toBe(true)
  })
  it('lecture recaps every 10 min, debate flags fallacies, all start with silence prompt off', () => {
    const by = Object.fromEntries(BUILTIN_MODES.map((m) => [m.id, m]))
    expect(by.lecture?.recapIntervalMin).toBe(10)
    expect(by.lecture?.cueTypes.answer).toBe(true)
    expect(by.debate?.cueTypes.fallacy).toBe(true)
    expect(BUILTIN_MODES.every((m) => !m.silencePrompt)).toBe(true)
  })
})

describe('startOrder (glasses Start, SPEC §5.1)', () => {
  it('keeps 字幕のみ separate from user categories, preserving group and within-group order', () => {
    const modes = ['字幕', '仕事', '字幕', '', '翻訳', 'その他'].map((category, i) => ({
      ...newCustomMode(String(i), i),
      category,
    }))
    const groups = groupModes(allModes(modes))
    expect(groups.map((g) => g.modes.map((m) => m.id))).toEqual([
      ['0', '2'],
      ['1'],
      ['3', '5'],
      ['4'],
      [CAPTIONS_ONLY_ID],
    ])
    expect(startOrder(modes).map((m) => m.id)).toEqual(['0', '2', '1', '3', '5', '4', CAPTIONS_ONLY_ID])
    expect(startOrder([])).toEqual([CAPTIONS_ONLY])
    expect(groupModes(modes).flatMap((g) => g.modes)).toHaveLength(modes.length)
    expect(startOrder(allModes(modes))).toEqual(startOrder(modes))
  })
  it('groups by category in list order, 字幕のみ last', () => {
    const [a, b] = BUILTIN_MODES
    if (!a || !b) throw new Error('modes')
    const x = { ...a, id: 'x', category: 'その他の分類' }
    const y = { ...b, id: 'y', category: a.category }
    expect(startOrder([a, x, y]).map((m) => m.id)).toEqual([a.id, 'y', 'x', CAPTIONS_ONLY_ID])
  })
})
it('migrates built-in and custom rows without enabling automatic search', () => {
  for (const m of [...BUILTIN_MODES, CAPTIONS_ONLY, newCustomMode('custom', 9)]) {
    const cueTypes: Partial<typeof m.cueTypes> = { ...m.cueTypes }
    delete cueTypes.named
    const old = { ...m, cueTypes }
    const parsed = ModeSchema.parse(old)
    expect(parsed.cueTypes.named).toBe(['conversation', 'lecture'].includes(m.id))
    expect(parsed.namedLookup).toBeFalsy()
    expect(ModeSchema.parse({ ...old, namedLookup: 'true' }).namedLookup).toBe(false)
    expect(ModeSchema.parse({ ...old, cueTypes: { ...cueTypes, explain: false } }).cueTypes.named).toBe(false)
    expect(ModeSchema.parse({ ...old, cueTypes: { ...cueTypes, named: false }, namedLookup: true }).namedLookup).toBe(
      false,
    )
  }
})
