import type { Settings } from '../config'
import type { AppDB, VoiceProfile } from '../db'
import type { Segment } from '../transcript/store'
import { saveVoice, type VoiceScope, voiceName } from '../voice-profiles'
import type { VoiceWindow } from './voice-evidence'
import { combineVoice, similarity } from './voice-samples'

export type SourceLine = Pick<Segment, 'startMs' | 'endMs' | 'speaker'> & { count: number }
export type LearnRequest = { session: string; revision: number; participant: string; ids: number[]; self: boolean }
export type VoiceConfirmation = (details: {
  signal: AbortSignal
  who: string
  seconds: number
  replacing: boolean
  saving: boolean
}) => Promise<boolean>
export type LearningInput = {
  ids: ReadonlySet<number>
  self: boolean
  name: string
  number: number
  segments: () => readonly Segment[]
  assigned: (s: Segment) => boolean
  active: () => boolean
  signal: AbortSignal
  confirm: VoiceConfirmation
}
export const expired = '会話や登録の状態が変わりました。発言を選び直してください。'

// A split final has a single trustworthy capture interval. Require every part.
export function eligible(input: LearningInput, windows: readonly VoiceWindow[], lines: WeakMap<Segment, SourceLine>) {
  const groups = new Map<SourceLine, number>()
  const excluded: Segment[] = []
  let selected = 0
  for (const s of input.segments()) {
    if (s.source === 'tab') continue
    if (!input.ids.has(s.id)) {
      excluded.push(s)
      continue
    }
    const line = lines.get(s)
    if (!line || !input.assigned(s) || (line.speaker !== 'unknown' && (line.speaker === 'self') !== input.self))
      return []
    groups.set(line, (groups.get(line) ?? 0) + 1)
    selected++
  }
  if (!selected || selected !== input.ids.size || [...groups].some(([line, n]) => line.count !== n)) return []
  const ranges = [...groups.keys()].sort((a, b) => a.startMs - b.startMs)
  return windows.filter((w) => {
    if (w.speaker !== 'unknown' && (w.speaker === 'self') !== input.self) return false
    if (excluded.some((s) => s.startMs < w.endMs && s.endMs > w.startMs)) return false
    let cursor = w.startMs
    for (const line of ranges) {
      if (line.startMs > cursor) break
      cursor = Math.max(cursor, line.endMs)
      if (cursor >= w.endMs) return true
    }
    return false
  })
}

export async function learnVoice(
  { db, scope, settings, profiles }: { db: AppDB; scope: VoiceScope; settings: Settings; profiles: VoiceProfile[] },
  input: LearningInput,
  lifetime: AbortSignal,
  current: () => VoiceWindow[],
) {
  const { self, confirm } = input
  const signal = AbortSignal.any([input.signal, lifetime])
  const name = self ? '自分' : voiceName(input.name, settings)
  if (!name || settings.privateMode || !input.active() || signal.aborted) return expired
  const windows = current()
  const seconds = windows.length * 3
  if (seconds < (self ? 90 : 15))
    return (
      '使える発話は' +
      seconds +
      '秒です。話者と役割を確認し、一人で3秒以上続けて話した発言を合計' +
      (self ? 90 : 15) +
      '秒以上選んでください。会話後に設定からも登録できます。'
    )
  const vector = combineVoice(windows.map((w) => w.vector))
  const old = profiles.find((p) => p.name === name)
  if (old?.expiresAt !== undefined) return '無記名の声は置き換えられません。声の登録を確認してください。'
  if (
    vector === 'mixed' ||
    profiles.some((p) =>
      p === old
        ? p.self !== self || similarity(vector, p.vector) < 0.55
        : similarity(vector, p.vector) >= 0.4 || windows.some((w) => similarity(w.vector, p.vector) >= 0.55),
    )
  )
    return '声が混ざっているか、登録と一致しません。別の発言を選ぶか、設定で声の登録を確認してください。'
  const active = () => {
    if (signal.aborted || !input.active()) return false
    const now = current()
    return windows.length === now.length && windows.every((w, i) => w === now[i])
  }
  const who = 'モード「' + scope.modeName + '」の話者' + input.number + '「' + input.name + '」を「' + name + '」'
  const ask = (saving: boolean) => confirm({ signal, who, seconds, replacing: !!old, saving })
  if (!(await ask(false))) return '登録を中止しました。'
  if (!active()) return expired
  const consentAt = Date.now()
  if (!(await ask(true))) return '登録を中止しました。'
  if (!active()) return expired
  await saveVoice(
    db,
    scope,
    { self, name, vector, consentAt },
    settings,
    active,
    old?.id,
    new Set(profiles.map((p) => p.id)),
  )
  return saved
}
export const saved = '声を登録し、話者推定を停止しました。'
