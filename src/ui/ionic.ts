import '@ionic/core/css/core.css'
import '@ionic/core/css/normalize.css'
import '@ionic/core/css/structure.css'
import '@ionic/core/css/typography.css'
import '@ionic/core/css/padding.css'
import '@ionic/core/css/palettes/dark.class.css'
import './theme.css'
import {
  actionSheetController,
  alertController,
  initialize,
  modalController,
  toastController,
} from '@ionic/core/components'
import { defineCustomElement as d46 } from '@ionic/core/components/ion-accordion.js'
import { defineCustomElement as d47 } from '@ionic/core/components/ion-accordion-group.js'
import { defineCustomElement as d01 } from '@ionic/core/components/ion-action-sheet.js'
import { defineCustomElement as d02 } from '@ionic/core/components/ion-alert.js'
import { defineCustomElement as d03 } from '@ionic/core/components/ion-app.js'
import { defineCustomElement as d04 } from '@ionic/core/components/ion-back-button.js'
import { defineCustomElement as d05 } from '@ionic/core/components/ion-badge.js'
import { defineCustomElement as d06 } from '@ionic/core/components/ion-button.js'
import { defineCustomElement as d07 } from '@ionic/core/components/ion-buttons.js'
import { defineCustomElement as d45 } from '@ionic/core/components/ion-checkbox.js'
import { defineCustomElement as d08 } from '@ionic/core/components/ion-chip.js'
import { defineCustomElement as d09 } from '@ionic/core/components/ion-content.js'
import { defineCustomElement as d10 } from '@ionic/core/components/ion-footer.js'
import { defineCustomElement as d11 } from '@ionic/core/components/ion-header.js'
import { defineCustomElement as d13 } from '@ionic/core/components/ion-input.js'
import { defineCustomElement as d14 } from '@ionic/core/components/ion-item.js'
import { defineCustomElement as d42 } from '@ionic/core/components/ion-item-divider.js'
import { defineCustomElement as d43 } from '@ionic/core/components/ion-item-group.js'
import { defineCustomElement as d15 } from '@ionic/core/components/ion-label.js'
import { defineCustomElement as d16 } from '@ionic/core/components/ion-list.js'
import { defineCustomElement as d17 } from '@ionic/core/components/ion-list-header.js'
import { defineCustomElement as d18 } from '@ionic/core/components/ion-modal.js'
import { defineCustomElement as d19 } from '@ionic/core/components/ion-nav.js'
import { defineCustomElement as d20 } from '@ionic/core/components/ion-note.js'
import { defineCustomElement as d21 } from '@ionic/core/components/ion-popover.js'
import { defineCustomElement as d22 } from '@ionic/core/components/ion-radio.js'
import { defineCustomElement as d23 } from '@ionic/core/components/ion-radio-group.js'
import { defineCustomElement as d44 } from '@ionic/core/components/ion-range.js'
import { defineCustomElement as d24 } from '@ionic/core/components/ion-reorder.js'
import { defineCustomElement as d25 } from '@ionic/core/components/ion-reorder-group.js'
import { defineCustomElement as d26 } from '@ionic/core/components/ion-segment.js'
import { defineCustomElement as d27 } from '@ionic/core/components/ion-segment-button.js'
import { defineCustomElement as d28 } from '@ionic/core/components/ion-select.js'
import { defineCustomElement as d29 } from '@ionic/core/components/ion-select-option.js'
import { defineCustomElement as d30 } from '@ionic/core/components/ion-select-popover.js'
import { defineCustomElement as d31 } from '@ionic/core/components/ion-spinner.js'
import { defineCustomElement as d32 } from '@ionic/core/components/ion-tab.js'
import { defineCustomElement as d33 } from '@ionic/core/components/ion-tab-bar.js'
import { defineCustomElement as d34 } from '@ionic/core/components/ion-tab-button.js'
import { defineCustomElement as d35 } from '@ionic/core/components/ion-tabs.js'
import { defineCustomElement as d41 } from '@ionic/core/components/ion-text.js'
import { defineCustomElement as d36 } from '@ionic/core/components/ion-textarea.js'
import { defineCustomElement as d37 } from '@ionic/core/components/ion-title.js'
import { defineCustomElement as d38 } from '@ionic/core/components/ion-toast.js'
import { defineCustomElement as d39 } from '@ionic/core/components/ion-toggle.js'
import { defineCustomElement as d40 } from '@ionic/core/components/ion-toolbar.js'
import { addIcons } from 'ionicons'
import { defineCustomElement as d12 } from 'ionicons/components/ion-icon.js'
import {
  addOutline,
  albumsOutline,
  chatbubblesOutline,
  checkmarkCircle,
  closeCircle,
  copyOutline,
  documentTextOutline,
  ellipseOutline,
  glassesOutline,
  helpCircleOutline,
  homeOutline,
  languageOutline,
  micOutline,
  pauseOutline,
  phonePortraitOutline,
  playOutline,
  remove,
  settingsOutline,
  shareOutline,
  sparklesOutline,
  stopOutline,
  textOutline,
  todayOutline,
  trashOutline,
  warningOutline,
} from 'ionicons/icons'
import type { VNode } from 'preact'
import { type Env, mountPage, type Overlays, unmountPage } from './env'

/** Ionic bootstrap (components build: only the elements we use are bundled) + overlay services. */
export function setupIonic(): void {
  initialize({ mode: 'ios' })
  for (const d of [
    d01,
    d02,
    d03,
    d04,
    d05,
    d06,
    d07,
    d08,
    d09,
    d10,
    d11,
    d12,
    d13,
    d14,
    d15,
    d16,
    d17,
    d18,
    d19,
    d20,
    d21,
    d22,
    d23,
    d24,
    d25,
    d26,
    d27,
    d28,
    d29,
    d30,
    d31,
    d32,
    d33,
    d34,
    d35,
    d36,
    d37,
    d38,
    d39,
    d40,
    d41,
    d42,
    d43,
    d44,
    d45,
    d46,
    d47,
  ])
    d()
  registerIcons()
}

export function registerIcons(): void {
  addIcons({
    addOutline,
    albumsOutline,
    todayOutline,
    helpCircleOutline,
    checkmarkCircle,
    chatbubblesOutline,
    closeCircle,
    copyOutline,
    ellipseOutline,
    glassesOutline,
    homeOutline,
    languageOutline,
    micOutline,
    pauseOutline,
    phonePortraitOutline,
    playOutline,
    remove,
    settingsOutline,
    shareOutline,
    sparklesOutline,
    stopOutline,
    documentTextOutline,
    textOutline,
    trashOutline,
    warningOutline,
  })
}

/** 外観 (I-112): ライト / ダーク / 自動 via Ionic's class-based dark palette. */
export function applyAppearance(pref: 'light' | 'dark' | 'auto'): void {
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
  const dark = pref === 'dark' || (pref === 'auto' && mq?.matches === true)
  document.documentElement.classList.toggle('ion-palette-dark', dark)
}

/** Dismissing the notice never releases the settings or mic queue (SPEC §10). */
export async function slowWrite(write: Promise<boolean>, micMessage?: string): Promise<void> {
  const toast = await toastController.create({
    message: micMessage ?? '設定の保存が完了していません。Evenアプリとの接続を確認してください。',
    position: micMessage ? 'bottom' : 'top',
    buttons: [{ text: '案内を閉じる', role: 'cancel' }],
    duration: 0,
  })
  const closed = toast.onWillDismiss().then(() => false)
  const settled = write.then(
    () => true,
    () => true,
  )
  await toast.present()
  if (await Promise.race([closed, settled])) await toast.dismiss()
}

export const confirmAction: Overlays['confirm'] = async ({ header, message, confirm, destructive, signal }) => {
  if (signal?.aborted) return false
  const a = await alertController.create({
    header,
    message,
    buttons: [
      { text: 'キャンセル', role: 'cancel' },
      { text: confirm, role: destructive ? 'destructive' : 'confirm' },
    ],
  })
  if (signal?.aborted) {
    a.remove()
    return false
  }
  await a.present()
  const result = a.onDidDismiss()
  const cancel = () => void a.dismiss(undefined, 'cancel')
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  try {
    const { role } = await result
    return !signal?.aborted && (role === 'destructive' || role === 'confirm')
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

export function ionicOverlays(getEnv: () => Env): Overlays {
  return {
    toast(message, tone = 'medium', position = 'top') {
      void toastController
        .create({ message, duration: 2200, position, ...(tone === 'medium' ? {} : { color: tone }) })
        .then((t) => t.present())
    },
    confirm: confirmAction,
    async ask({ header, message, buttons }) {
      let chosen: string | null = null
      const a = await alertController.create({
        header,
        message,
        buttons: buttons.map((b) => ({
          text: b.text,
          ...(b.value === 'cancel' ? { role: 'cancel' } : {}),
          handler: () => {
            chosen = b.value
          },
        })),
      })
      await a.present()
      await a.onDidDismiss()
      return chosen === 'cancel' ? null : chosen
    },
    async choose({ header, options }) {
      const s = await actionSheetController.create({
        header,
        buttons: [...options.map((o) => ({ text: o.text, data: o.value })), { text: 'キャンセル', role: 'cancel' }],
      })
      await s.present()
      const { data, role } = await s.onDidDismiss()
      return role === 'cancel' || typeof data !== 'string' ? null : data
    },
    present(content: VNode, o = {}) {
      const el = mountPage(content, getEnv())
      let modal: HTMLIonModalElement | null = null
      let closed = false
      void modalController
        .create(
          o.sheet
            ? { component: el, breakpoints: [0, o.sheet], initialBreakpoint: o.sheet, handle: true }
            : { component: el },
        )
        .then(async (m) => {
          modal = m
          void m.onDidDismiss().then(() => {
            unmountPage(el)
            o.onDismiss?.()
          })
          if (closed) return
          await m.present()
        })
      return {
        dismiss() {
          closed = true
          void modal?.dismiss()
        },
      }
    },
  }
}
