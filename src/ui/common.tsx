import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useState } from 'preact/hooks'
import { type LlmRecord, type MicSource, recordChip, type SttRecord } from '../config'
import type { ProviderKind } from '../providers'
import type { ControllerState } from './controller'
import { errorText, useController, useData, useEnv } from './env'

/** Shared bits for the phone UI (Ionic iOS patterns). */

/** Value from an Ionic input/change event (detail.value / detail.checked, else target.value). */
export function evValue(e: Event): string {
  const d = (e as CustomEvent<{ value?: unknown } | undefined>).detail
  if (d && d.value !== undefined && d.value !== null) return String(d.value)
  const t = e.target as { value?: unknown } | null
  return t?.value === undefined || t.value === null ? '' : String(t.value)
}

export function evChecked(e: Event): boolean {
  const d = (e as CustomEvent<{ checked?: unknown } | undefined>).detail
  if (d && typeof d.checked === 'boolean') return d.checked
  return (e.target as { checked?: unknown } | null)?.checked === true
}

export function Page({
  title,
  back = false,
  large = false,
  start,
  end,
  footer,
  children,
  contentRef,
}: {
  title: string
  back?: boolean
  large?: boolean
  start?: ComponentChildren
  end?: ComponentChildren
  footer?: ComponentChildren
  children?: ComponentChildren
  contentRef?: (el: HTMLElement | null) => void
}) {
  return (
    <>
      <ion-header translucent={true}>
        <ion-toolbar>
          {back || start ? <ion-buttons slot="start">{start ?? <ion-back-button text="戻る" />}</ion-buttons> : null}
          <ion-title>{title}</ion-title>
          {end ? <ion-buttons slot="end">{end}</ion-buttons> : null}
        </ion-toolbar>
      </ion-header>
      <ion-content fullscreen={true} color="light" ref={contentRef}>
        {large ? (
          <ion-header collapse="condense">
            <ion-toolbar color="light">
              <ion-title size="large">{title}</ion-title>
            </ion-toolbar>
          </ion-header>
        ) : null}
        {children}
      </ion-content>
      {footer ? (
        <ion-footer translucent={true}>
          <ion-toolbar>{footer}</ion-toolbar>
        </ion-footer>
      ) : null}
    </>
  )
}

const CHIP_COLOR = { 接続済み: 'success', 未設定: 'medium', キーが必要: 'warning' } as const

/** I-111 row chip. */
export function RecordChip({ record, kind }: { record: LlmRecord | SttRecord; kind: ProviderKind }) {
  const c = recordChip(record, kind)
  return (
    <ion-chip class="status-chip" color={CHIP_COLOR[c]} slot="end" data-chip={c}>
      {c}
    </ion-chip>
  )
}

/** Inline warning card. */
export function WarnCard({ children, action }: { children: ComponentChildren; action?: ComponentChildren }) {
  return (
    <div class="warn-card" role="alert">
      <ion-icon name="warning-outline" />
      <div style={{ flex: 1 }}>
        {children}
        {action ? <div style={{ marginTop: '6px' }}>{action}</div> : null}
      </div>
    </div>
  )
}

export function StorageWarning({ compact = false }: { compact?: boolean }) {
  const { lowStorage } = useData()
  return lowStorage ? (
    <WarnCard>
      {compact
        ? 'アプリの保存領域が残りわずかです。会話を保存できない場合があります。'
        : 'アプリの保存領域が残りわずかです。会話を保存できない場合があります。「会話」タブで不要な記録を整理してください。削除後、残量の反映には時間がかかる場合があります。'}
    </WarnCard>
  ) : null
}

export function micCloseWarning(source: MicSource | null | undefined): string {
  return source
    ? `${source === 'glasses' ? 'グラス' : 'スマホ'}のマイクがオンのままの可能性があります。`
    : 'マイクを閉じられませんでした。'
}

export const CLOSE_ONLY = '「再試行」でマイクだけを閉じ直します。'

export function canRetryClose({ live, micCloseSource, micCloseError }: ControllerState): boolean {
  if (!live) return !!micCloseError
  return !!micCloseSource && (live.phase === 'paused' || live.phase === 'interrupted')
}

/** Idle or paused (§10, §17.3). Never let a delayed close retry restart a live mic. */
export function MicCloseCard() {
  const env = useEnv()
  const { micCloseSource, live } = useController()
  const onRetry = async () => {
    if (!canRetryClose(env.controller.getState())) return
    try {
      await env.controller.retryMic()
    } catch (e) {
      env.overlays.toast(errorText(e, env), 'danger')
    }
  }
  return (
    <WarnCard
      action={
        <ion-button size="small" fill="clear" data-testid="mic-close-retry" onClick={() => void onRetry()}>
          再試行
        </ion-button>
      }
    >
      <span data-testid="mic-close-error">
        {micCloseWarning(micCloseSource)}
        {CLOSE_ONLY}
        {!live ? '閉じるまで翻訳は開始できません。' : null}
      </span>
    </WarnCard>
  )
}

/**
 * Ionic error display: `ion-invalid ion-touched` makes ion-input/ion-textarea show `errorText`.
 * Toggled via classList (ref) so Stencil's own host classes (hydrated, ios, …) are never wiped
 * by a `class` attribute write.
 */
export function invalid(err: string | undefined): (el: HTMLElement | null) => void {
  return (el) => {
    el?.classList.toggle('ion-invalid', err !== undefined)
    el?.classList.toggle('ion-touched', err !== undefined)
  }
}

export function Hint({ children }: { children: ComponentChildren }) {
  return <div class="hint">{children}</div>
}

export function useLocalZone() {
  const [, tick] = useState(0)
  useLayoutEffect(() => {
    const refresh = () => tick((n) => n + 1)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('pageshow', refresh)
    return () => {
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('pageshow', refresh)
    }
  }, [])
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}
