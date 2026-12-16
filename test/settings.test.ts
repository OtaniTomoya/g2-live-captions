import { describe, expect, it } from 'vitest'
import {
  activeLlm,
  canAddRecord,
  DEFAULT_SETTINGS,
  deleteRecord,
  editRecordEndpoint,
  type KeyValueStore,
  llmForUse,
  loadSettings,
  MAX_RECORDS,
  newLlmRecord,
  parseSettings,
  putRecord,
  recordChip,
  redact,
  SETTINGS_STORAGE_KEY,
  type Settings,
  SettingsSchema,
  saveSettings,
  setActive,
  USE_DEFAULT_EFFORT,
  validateLlmRecord,
  validateSettings,
  withoutKeys,
} from '../src/config'
import { NOT_WHITELISTED_MESSAGE } from '../src/providers'

const base = (): Settings => SettingsSchema.parse(structuredClone(DEFAULT_SETTINGS))

function withOpenAi(key = 'test-key-openai-000', model = 'test-model'): Settings {
  const s = base()
  const r = activeLlm(s)
  if (!r) throw new Error('no default llm')
  let next = putRecord(s, 'llm', { ...editRecordEndpoint(r, r.endpoint.baseUrl, key), model })
  const stt = next.sttProviders[0]
  if (!stt) throw new Error('no stt')
  next = putRecord(next, 'stt', editRecordEndpoint(stt, stt.endpoint.baseUrl, 'test-key-dg-0000'))
  return next
}

const mem = (init: Record<string, string> = {}): KeyValueStore & { data: Record<string, string> } => {
  const data = { ...init }
  return {
    data,
    get: async (k) => data[k] ?? '',
    set: async (k, v) => {
      data[k] = v
      return true
    },
  }
}

describe('settings schema', () => {
  it('empty / garbage input gives defaults, never throws', () => {
    for (const raw of ['', 'not json', 'null', '[]', '42', '{"version":1}']) {
      const s = parseSettings(raw)
      expect(s.version).toBe(2)
      expect(s.activeLlmId).toBe(DEFAULT_SETTINGS.activeLlmId)
    }
  })
  it('a corrupt field falls back alone', () => {
    const good = withOpenAi()
    const raw = JSON.parse(JSON.stringify(good))
    raw.display.cueHoldSec = 'x'
    raw.mic = 'ear'
    const s = parseSettings(JSON.stringify(raw))
    expect(s.display.cueHoldSec).toBe(20)
    expect(s.mic).toBe('glasses')
    expect(activeLlm(s)?.endpoint.apiKey).toBe('test-key-openai-000')
  })
  it('a corrupt record is dropped, others kept', () => {
    const raw = JSON.parse(JSON.stringify(withOpenAi()))
    raw.llmProviders.push({ id: 'bad' })
    expect(parseSettings(JSON.stringify(raw)).llmProviders.map((r: { id: string }) => r.id)).toEqual(['llm-openai'])
  })
  it('round-trips through the store', async () => {
    const st = mem()
    await saveSettings(st, withOpenAi())
    expect(Object.keys(st.data)).toEqual([SETTINGS_STORAGE_KEY])
    expect(await loadSettings(st)).toEqual(withOpenAi())
  })
  it('save failure throws (caller shows a toast)', async () => {
    await expect(saveSettings({ get: async () => '', set: async () => false }, base())).rejects.toThrow()
  })
  it('a failed read cannot become a writable first launch; a retry recovers the settings', async () => {
    const st = mem({ [SETTINGS_STORAGE_KEY]: JSON.stringify(withOpenAi()) })
    const read = st.get
    st.get = async () => {
      throw new Error('unavailable')
    }
    await expect(loadSettings(st)).rejects.toThrow()
    st.get = read
    expect(await loadSettings(st)).toEqual(withOpenAi())
    expect(await loadSettings(mem())).toEqual(base())
  })

  it.each(['not json', 'null', '[]', '100'])('does not treat unreadable saved settings as empty (%s)', async (raw) => {
    const st = mem({ [SETTINGS_STORAGE_KEY]: raw })
    await expect(loadSettings(st)).rejects.toThrow()
    expect(st.data[SETTINGS_STORAGE_KEY]).toBe(raw)
  })
})

describe('validation', () => {
  it('defaults need LLM key+model and STT key', () => {
    const fields = validateSettings(base())
      .map((i) => i.field)
      .sort()
    expect(fields).toEqual(['llm.apiKey', 'llm.model', 'stt.apiKey'])
  })
  it('captions-only needs STT only', () => {
    const s = withOpenAi()
    const noLlm = deleteRecord(s, 'llm', 'llm-openai')
    expect(validateSettings(noLlm, null)).toEqual([])
    expect(validateSettings(noLlm, 'cues').map((i) => i.field)).toEqual(['llm'])
  })
  it('checks the effective record of the use (SPEC §8.1), not only the default record', () => {
    const s = withOpenAi()
    const def = activeLlm(s)!
    const tr = { ...def, id: 'llm-tr', label: 'tr' }
    const own = { ...s, llmUse: { ...s.llmUse, translate: { recordId: 'llm-tr', model: null, effort: null } } }
    // Dedicated translation record valid, default deleted: translation may start, sessions may not.
    const noDefault = deleteRecord(putRecord(own, 'llm', tr), 'llm', def.id)
    expect(noDefault.activeLlmId).toBeNull()
    expect(validateSettings(noDefault, 'translate')).toEqual([])
    expect(validateSettings(noDefault, 'cues').map((i) => i.field)).toEqual(['llm'])
    expect(validateSettings(noDefault).map((i) => i.field)).toEqual(['llm'])
    // Dedicated translation record without a key: translation refused, sessions fine.
    const noKey = putRecord(own, 'llm', { ...tr, endpoint: { ...tr.endpoint, apiKey: '' } })
    expect(validateSettings(noKey, 'translate').map((i) => i.field)).toEqual(['llm.apiKey'])
    expect(validateSettings(noKey, 'cues')).toEqual([])
    // A use's model override fills a record whose own model is blank.
    const blank = putRecord(s, 'llm', { ...def, model: '' })
    expect(validateSettings(blank, 'cues').map((i) => i.field)).toEqual(['llm.model'])
    const withModel = { ...blank, llmUse: { ...blank.llmUse, cues: { recordId: null, model: 'm-1', effort: null } } }
    expect(validateSettings(withModel, 'cues')).toEqual([])
  })
  it('complete settings pass', () => {
    expect(validateSettings(withOpenAi())).toEqual([])
  })
  it('non-whitelisted origin is rejected with the spec message (A6)', () => {
    const r = editRecordEndpoint(newLlmRecord('custom', 'c1'), 'https://evil.example.com/v1', 'k-0000')
    const issues = validateLlmRecord({ ...r, model: 'm' })
    expect(issues).toEqual([{ field: 'llm.baseUrl', message: NOT_WHITELISTED_MESSAGE }])
  })
  it('custom record on a whitelisted origin may be keyless (SPEC §8)', () => {
    const r = editRecordEndpoint(newLlmRecord('custom', 'c1'), 'https://openrouter.ai/api/v1', '')
    expect(validateLlmRecord({ ...r, model: 'm' })).toEqual([])
  })
  it('preset record requires a key', () => {
    const r = newLlmRecord('openrouter', 'o1')
    expect(validateLlmRecord({ ...r, model: 'm' }).map((i) => i.field)).toEqual(['llm.apiKey'])
  })
  it('wss base URL is not valid for an LLM', () => {
    const r = editRecordEndpoint(newLlmRecord('custom', 'c1'), 'wss://api.openai.com/v1', '')
    expect(validateLlmRecord({ ...r, model: 'm' }).length).toBeGreaterThan(0)
  })
  it('chips', () => {
    const s = withOpenAi()
    const r = activeLlm(s)
    if (!r) throw new Error()
    expect(recordChip(r, 'llm')).toBe('接続済み')
    expect(recordChip({ ...r, endpoint: { ...r.endpoint, apiKey: '' } }, 'llm')).toBe('キーが必要')
    expect(recordChip({ ...r, model: '' }, 'llm')).toBe('未設定')
  })
})

describe('provider switching keeps keys (I-122, A23)', () => {
  it('OpenAI → OpenRouter → OpenAI keeps the OpenAI key', () => {
    let s = withOpenAi()
    const or = {
      ...editRecordEndpoint(newLlmRecord('openrouter', 'llm-or'), 'https://openrouter.ai/api/v1', 'test-key-or-0000'),
      model: 'x/y',
    }
    s = setActive(putRecord(s, 'llm', or), 'llm', 'llm-or')
    expect(activeLlm(s)?.endpoint.apiKey).toBe('test-key-or-0000')
    s = setActive(s, 'llm', 'llm-openai')
    expect(activeLlm(s)?.endpoint.apiKey).toBe('test-key-openai-000')
    expect(validateSettings(s)).toEqual([])
  })
  it('setActive to an unknown id is a no-op', () => {
    const s = withOpenAi()
    expect(setActive(s, 'llm', 'nope')).toBe(s)
  })
  it('deleting the active record clears the active id and its key', () => {
    const s = deleteRecord(withOpenAi(), 'llm', 'llm-openai')
    expect(s.activeLlmId).toBeNull()
    expect(JSON.stringify(s)).not.toContain('test-key-openai-000')
  })
  it('editing a record to another origin without a new key drops that key', () => {
    const s = withOpenAi()
    const r = activeLlm(s)
    if (!r) throw new Error()
    expect(editRecordEndpoint(r, 'https://api.groq.com/openai/v1', '').endpoint.apiKey).toBe('')
  })
})

describe('record limit keeps credentials (Codex #2)', () => {
  it('putRecord refuses the record past the limit; existing keys stay', () => {
    let s = withOpenAi()
    for (let i = 1; i < MAX_RECORDS; i++) s = putRecord(s, 'llm', newLlmRecord('groq', `g${i}`))
    expect(canAddRecord(s, 'llm')).toBe(false)
    expect(() => putRecord(s, 'llm', newLlmRecord('groq', 'over'))).toThrow(RangeError)
    expect(putRecord(s, 'llm', { ...newLlmRecord('groq', 'g1'), model: 'm' }).llmProviders).toHaveLength(MAX_RECORDS)
  })
  it('saveSettings rejects an oversized or invalid list without touching the store', async () => {
    const st = mem()
    await saveSettings(st, withOpenAi())
    const before = st.data[SETTINGS_STORAGE_KEY]
    const s = withOpenAi()
    const big = {
      ...s,
      llmProviders: [
        ...s.llmProviders,
        ...Array.from({ length: MAX_RECORDS }, (_, i) => newLlmRecord('groq', `x${i}`)),
      ],
    }
    await expect(saveSettings(st, big)).rejects.toThrow()
    const bad = { ...s, llmProviders: [...s.llmProviders, { id: '' } as never] }
    await expect(saveSettings(st, bad)).rejects.toThrow()
    expect(st.data[SETTINGS_STORAGE_KEY]).toBe(before)
  })
  it('a stored list longer than the limit loads every valid record', () => {
    const s = withOpenAi()
    const raw = {
      ...s,
      llmProviders: [...s.llmProviders, ...Array.from({ length: 30 }, (_, i) => newLlmRecord('groq', `y${i}`))],
    }
    expect(parseSettings(JSON.stringify(raw)).llmProviders).toHaveLength(31)
  })
})

describe('redaction', () => {
  it('removes configured keys and key-shaped strings', () => {
    const s = withOpenAi()
    const out = redact(
      'k=test-key-openai-000 dg=test-key-dg-0000 Authorization: Bearer abc.def sk-proj-ABCDEFGH12345678 https://x/?key=zzz AIzaSyA1234567890123456789012',
      s,
    )
    expect(out).not.toMatch(/test-key|abc\.def|sk-proj|zzz|AIza/)
  })
  it('masks short STT keys and processes identical mask characters once', () => {
    const s = withOpenAi()
    s.sttProviders[0]!.endpoint.apiKey = 'Z9x'
    expect(redact('確認Z9x', s)).toBe('確認***')
    for (const r of [...s.sttProviders, ...s.llmProviders]) r.endpoint.apiKey = '*'
    expect(redact('確認*', s)).toBe('確認***')
  })
  it('detects every sensitive range before masking short or overlapping keys', () => {
    const s = withOpenAi()
    s.sttProviders[0]!.endpoint.apiKey = 'Be'
    s.llmProviders[0]!.endpoint.apiKey = 'aba'
    expect(redact('Bearer exampleFakeValue 空 ababa', s)).toBe('*** 空 ***')
    expect(redact('?token=abcBe末尾', s)).toBe('***')
    expect(redact('Basic testaba-123', s)).toBe('***')
  })
  it('withoutKeys hides every key', () => {
    expect(JSON.stringify(withoutKeys(withOpenAi()))).not.toMatch(/test-key/)
  })
})

describe('考える量 (SPEC §8): migration-free default', () => {
  it('a stored LLM record without reasoningEffort (or with an unknown value) loads as minimal; new records too', () => {
    const fresh = newLlmRecord('openai', 'r1')
    expect(fresh.reasoningEffort).toBe('minimal')
    const { reasoningEffort: _drop, ...old } = fresh
    const s = parseSettings(
      JSON.stringify({ version: 2, llmProviders: [old, { ...old, id: 'r2', reasoningEffort: 'xxl' }] }),
    )
    expect(s.llmProviders.map((r) => r.reasoningEffort)).toEqual(['minimal', 'minimal'])
    const t = parseSettings(JSON.stringify({ version: 2, llmProviders: [{ ...fresh, reasoningEffort: 'auto' }] }))
    expect(t.llmProviders[0]?.reasoningEffort).toBe('auto')
  })
})

describe('AI per use (SPEC §8.1): migration-free settings', () => {
  it('stored settings without llmUse (or with corrupt entries) load with every use on the default', () => {
    const unset = { recordId: null, model: null, effort: null }
    const s = parseSettings(JSON.stringify({ version: 2 }))
    expect(s.llmUse).toEqual({ cues: unset, actions: unset, summary: unset, translate: unset })
    const t = parseSettings(
      JSON.stringify({
        version: 2,
        llmUse: { cues: { recordId: 'r1', model: 'm', effort: 'xxl' }, actions: 'junk', summary: { effort: 'high' } },
      }),
    )
    expect(t.llmUse.cues).toEqual({ recordId: 'r1', model: 'm', effort: null })
    expect(t.llmUse.actions).toEqual(unset)
    expect(t.llmUse.summary).toEqual({ recordId: null, model: null, effort: 'high' })
    expect(t.llmUse.translate).toEqual(unset)
  })

  it("llmForUse: the use's record + model override + effort, defaults 最小/低/中/最小; endpoint stays the record's", () => {
    const base = parseSettings('')
    const r1 = { ...newLlmRecord('openai', 'r1'), model: 'm1' }
    const r2 = { ...newLlmRecord('openrouter', 'r2'), model: 'm2' }
    const s: Settings = {
      ...base,
      llmProviders: [r1, r2],
      activeLlmId: 'r1',
      llmUse: { ...base.llmUse, summary: { recordId: 'r2', model: '  ', effort: null } },
    }
    expect(USE_DEFAULT_EFFORT).toEqual({ cues: 'minimal', actions: 'low', summary: 'medium', translate: 'minimal' })
    expect(llmForUse(s, 'cues')).toEqual({ ...r1, reasoningEffort: 'minimal' })
    expect(llmForUse(s, 'actions')?.reasoningEffort).toBe('low')
    expect(llmForUse(s, 'summary')).toEqual({ ...r2, reasoningEffort: 'medium' })
    expect(llmForUse({ ...s, activeLlmId: null }, 'cues')).toBeUndefined()
  })

  it('deleting a record resets the uses that called it to the default AI (model override dropped, effort kept)', () => {
    const base = parseSettings('')
    const r2 = newLlmRecord('openrouter', 'r2')
    const s: Settings = {
      ...base,
      llmProviders: [...base.llmProviders, r2],
      llmUse: {
        ...base.llmUse,
        summary: { recordId: 'r2', model: 'big', effort: 'high' },
        actions: { recordId: base.activeLlmId, model: 'x', effort: null },
      },
    }
    const out = deleteRecord(s, 'llm', 'r2')
    expect(out.llmUse.summary).toEqual({ recordId: null, model: null, effort: 'high' })
    expect(out.llmUse.actions).toEqual(s.llmUse.actions)
  })
})
