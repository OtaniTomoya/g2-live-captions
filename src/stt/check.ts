import { STATUS_TEXT, type Status } from '../status'
import { STT_REASON, type SttEvent, type SttStatus } from './types'

export function manualRetryOnly(status: SttStatus) {
  return status.kind === 'error' && (status.reason === STT_REASON.storage || status.reason === STT_REASON.quota)
}

/** Status line for the `stt` source (SPEC §5.8). null = nothing to report. */
export function sttStatusLine(s: SttStatus): Status | null {
  if (s.kind === 'error' && s.reason === STT_REASON.storage) return { severity: 'error', text: STATUS_TEXT.sttStorage }
  if (s.kind === 'error' && s.fallback && s.fallback !== 'lost')
    return {
      severity: 'error',
      text:
        s.reason === STT_REASON.keyNeeded
          ? STATUS_TEXT.fallbackKey
          : s.reason === STT_REASON.quota
            ? STATUS_TEXT.fallbackQuota
            : STATUS_TEXT.fallbackConfig,
    }
  if (s.fallback) {
    const text =
      s.fallback === 'lost'
        ? STATUS_TEXT.fallbackLost
        : s.fallback === 'loading'
          ? STATUS_TEXT.fallbackLoading
          : s.fallback === 'returning'
            ? STATUS_TEXT.fallbackReturn
            : s.kind === 'gaveUp'
              ? STATUS_TEXT.fallbackRetry
              : STATUS_TEXT.fallbackActive
    return { severity: 'warn', text }
  }
  switch (s.kind) {
    case 'idle':
      return null
    case 'connecting':
      return { severity: 'info', text: STATUS_TEXT.connecting }
    case 'listening':
      return { severity: 'info', text: STATUS_TEXT.listening }
    case 'reconnecting':
      return { severity: 'warn', text: s.cause === 'service' ? STATUS_TEXT.sttService : STATUS_TEXT.reconnecting }
    case 'gaveUp':
      return { severity: 'error', text: STATUS_TEXT.sttGaveUp }
    case 'error':
      if (s.reason === STT_REASON.local) return { severity: 'error', text: STATUS_TEXT.localSpeech }
      if (s.reason === STT_REASON.quota) return { severity: 'error', text: STATUS_TEXT.sttQuota }
      if (s.reason === STT_REASON.failed) return { severity: 'error', text: STATUS_TEXT.sttStartFailed }
      return {
        severity: 'error',
        text: s.reason === STT_REASON.keyNeeded ? STATUS_TEXT.keyNeeded : STATUS_TEXT.settingsMissing,
      }
  }
}

/** 動作チェック stage 4 (§8): the frames give a final containing speech within 10 s. */
export const STT_CHECK_MS = 10_000

export type SttCheckResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly cause: 'notConnected' | 'noResults' | 'noSpeech'; readonly message: string }

export const STT_CHECK_MESSAGE = {
  notConnected: '音声認識に接続できません。APIキーと接続先を確認してください',
  noResults: '音声が音声認識に届いていません。マイクとネットワークを確認してください',
  noSpeech: '声が文字になりません。言語とモデルの設定を確認してください',
} as const

/** Feed every SttEvent of the check run; `result(now)` returns a verdict once one is known. */
export class SttCheck {
  private opened = false
  private results = false
  private failed = false
  private rejection: string | undefined
  private speech: string | null = null

  constructor(
    private readonly startedAt: number,
    private readonly local = false,
  ) {}

  feed(e: SttEvent): void {
    if (e.type === 'status') {
      if (e.status.kind === 'listening') this.opened = true
      if (e.status.kind === 'gaveUp') this.failed = true
      if (e.status.kind === 'error')
        this.rejection =
          e.status.reason === STT_REASON.badEndpoint
            ? '音声認識の接続先、モデル、言語を確認してください'
            : e.status.reason
    } else if (e.type === 'results') this.results = true
    else if (e.type === 'final' && e.text.trim() !== '' && this.speech === null) this.speech = e.text
  }

  result(now: number): SttCheckResult | null {
    if (this.rejection) return { ok: false, cause: 'notConnected', message: this.rejection }
    if (this.speech !== null) return { ok: true, text: this.speech }
    if (this.failed && !this.opened) return fail('notConnected')
    if (this.local) {
      if (now - this.startedAt < 30000) return null
      return this.results ? fail('noSpeech') : { ok: false, cause: 'notConnected', message: STT_REASON.local }
    }
    if (now - this.startedAt < STT_CHECK_MS) return null
    if (!this.opened) return fail('notConnected')
    return fail(this.results ? 'noSpeech' : 'noResults')
  }
}

const fail = (cause: 'notConnected' | 'noResults' | 'noSpeech'): SttCheckResult => ({
  ok: false,
  cause,
  message: STT_CHECK_MESSAGE[cause],
})
