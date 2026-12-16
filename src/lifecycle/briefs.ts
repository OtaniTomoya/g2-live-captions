import { liveQuery } from 'dexie'
import { type Agenda, lensLead, upcoming } from '../agenda'
import { type AppDB, localDay, nextMidnight } from '../db'
import { usableSpeech } from '../recap'
import type { TaskRow } from '../tasks'

type Card = { kind: 'meeting' | 'daily' | 'draft'; key: string; title: string; line: string }

// Only the eligibility date leaves the read transaction. No draft is generated here.
export class Briefs {
  private session: string | null = null
  private savedDay = ''
  private sub?: { unsubscribe(): void } | undefined
  private dismissed = { meeting: '', daily: '', draft: '' }
  private shown: Card | undefined
  private protectedTap = false
  constructor(
    private db: AppDB,
    private redraw: () => void,
  ) {}
  private observe(id: string | null) {
    if (this.session === id) return
    this.sub?.unsubscribe()
    this.sub = undefined
    this.session = id
    this.savedDay = ''
    if (!id) return
    this.sub = liveQuery(() =>
      this.db
        .transaction('r', this.db.sessions, this.db.segments, async () => {
          const row = await this.db.sessions.get(id)
          if (!row || row.endedAt === null || row.saveIncomplete) return ''
          const rows = await this.db.segments.where('sessionId').equals(id).toArray()
          return rows.length && rows.every(usableSpeech) ? localDay(row.endedAt) : ''
        })
        .catch(() => ''),
    ).subscribe({
      next: (day) => {
        if (this.session !== id || day === this.savedDay) return
        this.savedDay = day
        this.redraw()
      },
      error: () => {
        this.savedDay = ''
        this.redraw()
      },
    })
  }
  clear() {
    this.observe(null)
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
    this.dismissed[this.shown.kind] = this.shown.key
    this.shown = undefined
    this.protectedTap = true
    return true
  }
  card(now: number, agenda: Agenda | undefined, tasks: TaskRow[] | null | undefined, id: string | null) {
    this.observe(id)
    const today = localDay(now)
    const snapshot = agenda?.snapshot()
    const event = snapshot && upcoming(snapshot, now, lensLead)
    const key = agenda?.generation + '-' + event?.start
    let current: Card | undefined
    if (event && agenda && key !== this.dismissed.meeting) {
      const time = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
        event.start,
      )
      current = {
        kind: 'meeting',
        key,
        title: '会議まで' + Math.ceil((event.start - now) / 60000) + '分',
        line: (localDay(event.start) === today ? '' : '明日 ') + time + '　' + agenda.title(event),
      }
    } else if (id && this.savedDay === today && id !== this.dismissed.draft) {
      current = { kind: 'draft', key: id, title: '会話後', line: 'スマホの会話詳細で下書き作成' }
    } else if (this.dismissed.daily !== today) {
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
