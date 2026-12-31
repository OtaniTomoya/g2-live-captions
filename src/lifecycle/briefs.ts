import { liveQuery } from 'dexie'
import { type Agenda, lensLead, upcoming } from '../agenda'
import { containsCredential, type Settings } from '../config'
import { type AppDB, localDay, nextMidnight, usageOn } from '../db'
import { planRecap } from '../recap'
import type { TaskRow } from '../tasks'

export type SavedBrief = { id: string; settings: Settings }
type Card = { kind: 'meeting' | 'daily' | 'draft'; key: string; title: string; line: string }

// Keep just eligibility in memory. Draft generation stays behind the phone action.
export class Briefs {
  private session: SavedBrief | null = null
  private scope = ''
  private ready = false
  private sub?: { unsubscribe(): void } | undefined
  private dismissed = new Set<string>()
  private shown: Card | undefined
  private protectedTap = false
  constructor(
    private db: AppDB,
    private redraw: () => void,
  ) {}
  private observe(source: SavedBrief | null, now: number) {
    const day = source ? localDay(now) : ''
    const scope = source ? day + Intl.DateTimeFormat().resolvedOptions().timeZone : ''
    if (this.session?.id === source?.id && this.session?.settings === source?.settings && scope === this.scope) return
    this.sub?.unsubscribe()
    this.sub = undefined
    this.session = source
    this.scope = scope
    this.ready = false
    if (!source) return
    const { id, settings } = source
    const update = (ready: boolean) => {
      if (this.session !== source || this.ready === ready) return
      this.ready = ready
      this.redraw()
    }
    this.sub = liveQuery(() =>
      this.db
        .transaction('r', this.db.sessions, this.db.segments, this.db.usage, async () => {
          const row = await this.db.sessions.get(id)
          if (!row || row.endedAt === null || localDay(row.endedAt) !== day || row.saveIncomplete) return false
          const rows = await this.db.segments.where('sessionId').equals(id).toArray()
          if (!rows.length || rows.some((row) => containsCredential(row.editedText ?? row.text, settings))) return false
          const calls = planRecap(rows).calls
          return (await usageOn(this.db, now)).llmCalls + calls <= settings.caps.dailyCalls
        })
        .catch(() => false),
    ).subscribe({ next: update, error: () => update(false) })
  }
  clear() {
    this.observe(null, 0)
    if (this.shown) this.protectedTap = true
    this.shown = undefined
  }
  get guard() {
    return this.protectedTap
  }
  acknowledge() {
    this.protectedTap = false
  }
  dismiss() {
    if (!this.shown) return false
    this.dismissed.add(this.shown.kind + ':' + this.shown.key)
    this.shown = undefined
    this.protectedTap = true
    return true
  }
  card(now: number, agenda: Agenda | undefined, tasks: TaskRow[] | null | undefined, source: SavedBrief | null) {
    this.observe(source, now)
    const id = source?.id
    const today = localDay(now)
    const snapshot = agenda?.snapshot()
    const event = snapshot && upcoming(snapshot, now, lensLead)
    const key = agenda?.generation + '-' + event?.start
    let current: Card | undefined
    if (event && agenda && !this.dismissed.has('meeting:' + key)) {
      const time = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
        event.start,
      )
      current = {
        kind: 'meeting',
        key,
        title: '会議まで' + Math.ceil((event.start - now) / 60000) + '分',
        line: agenda.hasSuggestion(event)
          ? time + '　スマホで会議前の要約候補を確認'
          : (localDay(event.start) === today ? '' : '明日 ') + time + '　' + agenda.title(event),
      }
    } else if (id && this.ready && !this.dismissed.has('draft:' + id)) {
      current = { kind: 'draft', key: id, title: '会話後', line: 'スマホの会話詳細で下書き作成' }
    } else if (!this.dismissed.has('daily:' + today)) {
      const parts: string[] = []
      if (tasks) parts.push('今日期限 ' + tasks.filter((t) => t.due === today).length + '件')
      if (snapshot?.phase === 'ready') {
        const end = nextMidnight(now)
        parts.push('残りの予定 ' + snapshot.events.filter((e) => e.end > now && e.start < end).length + '件')
      }
      if (parts.length) current = { kind: 'daily', key: today, title: '今日の概要', line: parts.join('　') }
    }
    if (this.shown && !current) this.protectedTap = true
    this.shown = current
    return current
  }
}
