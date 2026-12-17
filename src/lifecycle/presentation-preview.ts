import { liveQuery } from 'dexie'
import { documentCredential, llmForUse, originOf, type Settings, validateLlmRecord } from '../config'
import { type DocumentLookup, presentationDocuments } from '../cues/references'
import type { AppDB } from '../db'
import { makeDraft } from '../followup'
import { shortInstruction } from '../generate-mode'
import { readerPages } from '../glasses/reader-text'
import { prepareCueText, unsafeTranscript, withoutWebLinks } from '../glasses/text'
import { abortable } from '../llm/client'
import type { Point } from '../recap'

export type QuestionView = {
  id: string
  question: string
  ids: string[]
  message: string
  busy: boolean
  ticket: string
  hits?: DocumentLookup['hits']
  origin?: string
  answer?: Point[]
}
export class PresentationPreview {
  private watch?: { unsubscribe(): void }
  private documents?: DocumentLookup
  readonly lifetime = new AbortController()
  private readonly state: QuestionView
  get view() {
    return structuredClone(this.state)
  }
  constructor(
    question: string,
    readonly settings: Settings,
    private refresh: () => void,
    private invalidate: () => void,
    ids: string[] = [],
  ) {
    this.state = { id: crypto.randomUUID(), question, ids, busy: false, message: '', ticket: '' }
  }
  stop() {
    this.lifetime.abort()
    this.watch?.unsubscribe()
  }
  async find(db: AppDB, question: string, ids: string[], getSettings: () => Settings) {
    const {
      state: view,
      settings,
      lifetime: { signal },
    } = this
    if (signal.aborted || view.hits || view.busy) return
    const input = shortInstruction.safeParse(question)
    if (!input.success || documentCredential(input.data, settings)) {
      view.message = 'キーや改行を含めず、質問を1〜500文字で入力してください。'
      this.refresh()
      return
    }
    view.question = input.data
    view.ids = [...ids]
    view.busy = true
    view.message = '端末内の資料を検索中'
    this.refresh()
    const docs = await presentationDocuments(db, ids, input.data, signal, getSettings)
    if (signal.aborted) return
    if (settings !== getSettings()) return this.invalidate()
    view.busy = false
    if (!docs || docs === 'credential') {
      view.message =
        docs === 'credential'
          ? '認証情報を含む可能性があります。別の資料を選んでください。'
          : docs === null
            ? '資料を確認できません。もう一度お試しください。'
            : '一致する抜粋がありません。質問や資料を変えてください。'
    } else {
      this.documents = docs
      view.hits = docs.hits
      const llm = llmForUse(settings, 'actions')
      const origin = llm && !validateLlmRecord(llm).length && originOf(llm.endpoint.baseUrl)
      if (!settings.display.showSupport) view.message = 'AIを使うには会話サポートをオンにしてください。'
      else if (!origin) view.message = 'クイック操作のAIを設定してください。'
      else {
        view.origin = origin
        view.ticket = crypto.randomUUID()
        view.message = '送信する内容を確認してください。'
      }
      this.watch = liveQuery(() => docs.valid().catch(() => false)).subscribe({
        next: (valid) => {
          if (!valid && !signal.aborted) this.invalidate()
        },
        error: () => {
          if (!signal.aborted) this.invalidate()
        },
      })
    }
    this.refresh()
  }
  private confirm(ticket: string, current: Settings) {
    const { state: view } = this
    if (
      !this.documents ||
      !ticket ||
      ticket !== view.ticket ||
      !view.origin ||
      view.busy ||
      current !== this.settings ||
      this.lifetime.signal.aborted
    )
      return
    view.ticket = ''
    view.busy = true
    return { documents: this.documents, question: view.question }
  }

  async answer(
    ticket: string,
    deps: Parameters<typeof makeDraft>[0],
    run: Pick<Extract<Parameters<typeof makeDraft>[1], { rows: unknown }>, 'active' | 'remaining' | 'reserve'>,
  ) {
    if (!run.active() || deps.savingAI?.()) return
    const approved = this.confirm(ticket, deps.getSettings())
    if (!approved) return
    const view = this.state
    delete view.origin
    view.message = '資料から回答を準備中'
    this.refresh()
    const limit = AbortSignal.timeout(30000)
    const signal = AbortSignal.any([this.lifetime.signal, limit])
    let spentCalls = 0
    const pending = makeDraft(
      deps,
      { ...approved, rows: [], roster: [], active: run.active, remaining: run.remaining, reserve: run.reserve },
      signal,
      (spent, total) => {
        if (signal.aborted) return
        spentCalls = spent
        view.message = (spent === 1 ? '回答を作成中' : '引用を照合中') + '　AI ' + spent + '/' + total + '回'
        this.refresh()
      },
    )
    const result = await abortable(pending, signal).catch(() => undefined)
    if (this.lifetime.signal.aborted) return
    if (!run.active() || this.settings !== deps.getSettings()) return this.invalidate()
    view.busy = false
    if (limit.aborted) {
      const timeout = '時間内に回答できませんでした。'
      view.message = timeout + ' AIの利用回数を確認中です。'
      void pending.then(
        (final) => {
          if (this.lifetime.signal.aborted) return
          view.message = timeout + ' AI ' + final.spent + '回'
          this.refresh()
        },
        () => {
          if (this.lifetime.signal.aborted) return
          view.message = timeout + ' AIの利用回数を確認できません。'
          this.refresh()
        },
      )
    } else
      view.message = (result?.message ?? '回答を作成できませんでした。') + ' AI ' + (result?.spent ?? spentCalls) + '回'
    if (result?.answer && !limit.aborted) {
      const text = withoutWebLinks(prepareCueText(result.answer.map((p) => p.text).join('\n')), [])
      const pages = readerPages(text)
      if (
        !text.trim() ||
        unsafeTranscript(text, this.settings) ||
        pages.some((page) => unsafeTranscript(page, this.settings))
      ) {
        view.message = 'グラスに表示できる回答がありません。 AI ' + result.spent + '回'
      } else {
        view.answer = result.answer
        this.refresh()
        return pages
      }
    }
    this.refresh()
  }
}
