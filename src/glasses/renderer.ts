import {
  type CreateStartUpPageContainer,
  ImageRawDataUpdate,
  ImageRawDataUpdateResult,
  type RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerUpgrade,
} from '@evenrealities/even_hub_sdk'
import { containsStoredKey, type Settings } from '../config'
import { type Bitmap, emptyBitmap, encodeImage } from './aperture'
import type { Frame } from './frame'
import {
  clampContent,
  containerRef,
  createPayload,
  type ImageBox,
  type ImageRole,
  KEEP,
  LIMITS,
  type PagePayload,
  pagePayload,
  rebuildContents,
  rebuildPayload,
  roleInnerWidth,
  type TextBox,
  type TextRole,
} from './layout'
import { composeStatus } from './text'
import { type Clock, systemClock, WriteLane } from './writer'

/**
 * Thin glue between composed frames and the bridge (SPEC §5.6). The only lens module that calls
 * the bridge. `createStartUpPageContainer` until success, `rebuildPageContainer` when the page layout
 * changes, `textContainerUpgrade` / `updateImageRawData` through the paced write lanes.
 */

/** Shared bridge (§17.4). Releasing ownership is not evidence that the page was replaced. */
export type LensChange = 'owned' | 'released' | 'replaced'

/** The bridge calls the renderer needs (EvenAppBridge satisfies it). */
export interface LensBridge {
  createStartUpPageContainer(c: CreateStartUpPageContainer): Promise<StartUpPageCreateResult | 'dropped'>
  rebuildPageContainer(c: RebuildPageContainer): Promise<boolean | 'dropped'>
  textContainerUpgrade(c: TextContainerUpgrade): Promise<boolean>
  updateImageRawData(d: ImageRawDataUpdate): Promise<ImageRawDataUpdateResult>
  /** The shared bridge reads the frame only after the other view's outstanding writes settle. */
  sendLatestPage?(read: () => PagePayload | null): Promise<boolean | 'dropped'>
  onLensChange?(cb: (change: LensChange) => void): () => void
  /** Only a real native create by either owner can unlock the glasses mic. */
  readonly nativePage?: Pick<PageCreation, 'created' | 'wait'>
}

/** One successful creation per launch. A timed-out attempt must leave no listener behind. */
export class PageCreation {
  private readonly waiting = new Set<() => void>()
  private confirmed = false

  get created(): boolean {
    return this.confirmed
  }

  confirm(): void {
    this.confirmed = true
    for (const done of this.waiting) done()
  }

  wait(timeoutMs?: number): Promise<boolean> {
    if (this.confirmed) return Promise.resolve(true)
    // WebView suspension may delay the timer and pause the monotonic clock.
    const wall = Date.now()
    const tick = performance.now()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.waiting.delete(done)
        const elapsed = Date.now() - wall
        const monotonic = performance.now() - tick
        resolve(
          this.confirmed &&
            (timeoutMs === undefined || (elapsed >= 0 && monotonic >= 0 && Math.max(elapsed, monotonic) <= timeoutMs)),
        )
      }
      const timer = timeoutMs === undefined ? undefined : setTimeout(done, timeoutMs)
      this.waiting.add(done)
    })
  }
}

export type WriteTarget = TextRole | ImageRole | 'page'

export interface RendererOptions {
  readonly settings?: () => Settings
  readonly textIntervalMs?: number
  readonly imageIntervalMs?: number
  readonly onPortraitFailure?: (bitmap: Bitmap) => void
  /** A write failed twice (status warn, SPEC §5.6). */
  readonly onError?: (target: WriteTarget) => void
  /** A target that had failed was written successfully again, or left the page (its stale
   *  content is gone). Check `hasFailedWrites` before clearing a shared warning. */
  readonly onRecover?: (target: WriteTarget) => void
  readonly clock?: Clock
}

export const TEXT_INTERVAL_MS = 150
/** ≤ 4 image updates per second across all image containers (SPEC §5.6, Q7). */
export const IMAGE_INTERVAL_MS = 250
const PAGE_BACKOFF_MS = 1000
const PAGE_BACKOFF_MAX_MS = 5000

function sameBitmap(a: Bitmap, b: Bitmap): boolean {
  if (a.w !== b.w || a.h !== b.h || a.px.length !== b.px.length) return false
  for (let i = 0; i < a.px.length; i++) if (a.px[i] !== b.px[i]) return false
  return true
}

export class GlassesRenderer {
  private readonly clock: Clock
  private readonly text = new Map<TextRole, WriteLane<string>>()
  private readonly image: WriteLane<Bitmap>
  private base: Frame | null = null
  private notice = { id: '', label: '', allowed: () => false, since: 0 }
  private desired: Frame | null = null
  private shownKey: string | null = null
  private readonly firstPage = new PageCreation()
  private pageBusy = false
  private pageDirty = false
  private pageFailures = 0
  private pageFailedReported = false
  private endBackoff: (() => void) | null = null
  private disposed = false
  /** Targets reported via onError and not yet recovered. */
  private readonly failedTargets = new Set<WriteTarget>()
  /** Bumped by invalidate(): a page sent before it no longer counts as shown. */
  private epoch = 0
  private readonly unsubLens: (() => void) | undefined

  constructor(
    private readonly bridge: LensBridge,
    private readonly o: RendererOptions = {},
  ) {
    this.clock = o.clock ?? systemClock
    this.image = new WriteLane<Bitmap>({
      minIntervalMs: o.imageIntervalMs ?? IMAGE_INTERVAL_MS,
      equals: sameBitmap,
      send: async (key, bmp) => {
        const r = await this.bridge.updateImageRawData(
          new ImageRawDataUpdate({ ...containerRef(key as ImageRole), imageData: encodeImage(bmp) }),
        )
        return r === ImageRawDataUpdateResult.success
      },
      onError: (k, bmp) => {
        if (k === 'portrait') this.o.onPortraitFailure?.(bmp)
        this.failed(k as ImageRole)
      },
      onRecover: (k) => this.recovered(k as ImageRole),
      clock: this.clock,
    })
    this.unsubLens = bridge.onLensChange?.((change) => {
      if (change === 'owned') return this.invalidate()
      if (change === 'released') {
        // No dropped upgrade from this view can now count as a successful retry.
        this.epoch++
        this.shownKey = null
        for (const l of this.lanes()) l.pause()
        return
      }
      // The other view's native page replaced all our targets after the host drained writes.
      this.pageFailures = 0
      this.pageFailedReported = false
      this.endBackoff?.()
      for (const l of this.lanes()) l.clearFailed()
      for (const t of [...this.failedTargets]) this.recovered(t)
    })
  }

  /** True once the start-up page exists (the glasses mic may open only after that, SPEC §2). */
  get isCreated(): boolean {
    return (this.bridge.nativePage ?? this.firstPage).created
  }

  /** Start also uses its status line for instructions (tap to retry mic close). */
  promptReady(screen: 'reader' | 'start' | 'paused' | 'endConfirm' | 'menu' | 'session', stableMs = 0): boolean {
    const frame = this.desired
    if (
      this.disposed ||
      !this.isCreated ||
      this.pageBusy ||
      frame?.layout.screen !== screen ||
      this.shownKey !== frame.layout.key
    )
      return false
    // Acknowledging the mask is not confirmation of the original question or instructions.
    if (
      screen === 'start' &&
      frame.positionRequired &&
      this.base &&
      (frame.text.main !== this.base.text.main ||
        frame.text.footer !== this.base.text.footer ||
        frame.text.trigger !== this.base.text.trigger ||
        !frame.text.status?.startsWith(this.base.text.status ?? ''))
    )
      return false
    // Native list labels are part of the layout key and arrive with the page.
    if (screen === 'menu') return true
    const delivered = (role: TextRole) =>
      this.text
        .get(role)
        ?.isDelivered(role, clampContent(frame.text[role] ?? '', LIMITS.upgradeChars, KEEP[role]), stableMs) === true
    if (screen === 'start' && (frame.text.dow0 !== undefined || frame.positionRequired))
      return frame.layout.boxes.every((b) => b.kind !== 'text' || delivered(b.role))
    if (screen === 'session') return delivered('cue')
    return (
      delivered('main') &&
      ((screen !== 'reader' && !frame.positionRequired) || delivered('footer')) &&
      (screen !== 'start' || delivered('status'))
    )
  }

  /** Some target still shows stale content after repeated write failures (SPEC §5.6). */
  get hasFailedWrites(): boolean {
    return this.failedTargets.size > 0
  }

  private failed(t: WriteTarget): void {
    this.failedTargets.add(t)
    this.o.onError?.(t)
  }

  private recovered(t: WriteTarget): void {
    this.failedTargets.delete(t)
    this.o.onRecover?.(t)
  }

  /** A late success counts for the next start only. */
  whenCreated(timeoutMs?: number): Promise<boolean> {
    return (this.bridge.nativePage ?? this.firstPage).wait(timeoutMs)
  }

  /** The startup warning can already own a native page. Wait for this renderer to replace it. */
  whenFirstPageSent(timeoutMs?: number): Promise<boolean> {
    return this.firstPage.wait(timeoutMs)
  }

  /** Show a frame: rebuild if its layout differs from the page on the lens, else paced writes. */
  show(frame: Frame): void {
    if (this.disposed) return
    this.base = frame
    this.present(frame)
  }

  reminder(id: string, label: string, allowed: () => boolean): boolean {
    if (this.disposed) return false
    const n = this.notice
    if (id !== n.id || label !== n.label) {
      this.notice = { id, label, allowed, since: this.clock.now() }
      if (this.base) this.present(this.base)
      return false
    }
    if (!label || !this.base) return false
    const notice = this.withNotice(this.base)
    const next = this.mask(notice)
    if (next.text.status !== this.desired?.text.status) {
      this.present(this.base)
      return false
    }
    return (
      notice !== this.base &&
      next.text.status === notice.text.status &&
      !this.pageBusy &&
      this.shownKey === next.layout.key &&
      this.clock.now() - n.since >= 4000 &&
      this.text.get('status')?.isDelivered('status', next.text.status ?? '', 4000) === true
    )
  }

  private mask(frame: Frame): Frame {
    const settings = this.o.settings?.()
    if (!settings) return frame
    const text = { ...frame.text }
    for (const role of Object.keys(text) as TextRole[]) {
      const value = text[role]
      if (value && (containsStoredKey(value, settings) || containsStoredKey(value.replace(/\s/gu, ''), settings)))
        text[role] = '非表示'
    }
    return { ...frame, text }
  }

  private withNotice(frame: Frame): Frame {
    const { label, allowed } = this.notice
    if (
      !label ||
      !allowed() ||
      frame.text.status === undefined ||
      (frame.layout.screen === 'start' && !frame.text.main)
    )
      return frame
    const width = roleInnerWidth(frame.layout, 'status')
    if (!width) return frame
    const status = composeStatus(frame.text.status, label, width)
    const suffix = status.slice(frame.text.status.length).trimStart()
    if (suffix !== label && Array.from(suffix).length < 11) return frame
    return { ...frame, text: { ...frame.text, status } }
  }

  private present(original: Frame) {
    const frame = this.mask(this.withNotice(original))
    this.desired = frame
    if (this.pageBusy || !this.firstPage.created || frame.layout.key !== this.shownKey) this.requestPage()
    else this.pushContents(frame)
  }

  /** The lens page was replaced by someone else (SPEC §17.4): redraw the whole wanted frame. */
  invalidate(): void {
    if (this.disposed) return
    this.epoch++
    this.shownKey = null
    if (this.desired) this.requestPage()
  }

  dispose(): void {
    this.unsubLens?.()
    this.disposed = true
    this.endBackoff?.()
    for (const l of this.text.values()) l.dispose()
    this.image.dispose()
    this.base = null
    this.desired = null
  }

  private lane(role: TextRole): WriteLane<string> {
    let l = this.text.get(role)
    if (!l) {
      l = new WriteLane<string>({
        minIntervalMs: this.o.textIntervalMs ?? TEXT_INTERVAL_MS,
        equals: (a, b) => a === b,
        send: (key, content) =>
          this.bridge.textContainerUpgrade(new TextContainerUpgrade({ ...containerRef(key as TextRole), content })),
        onError: (k) => this.failed(k as TextRole),
        onRecover: (k) => this.recovered(k as TextRole),
        clock: this.clock,
      })
      this.text.set(role, l)
    }
    return l
  }

  private lanes(): WriteLane<unknown>[] {
    return [...this.text.values(), this.image] as WriteLane<unknown>[]
  }

  private pushContents(frame: Frame): void {
    for (const b of frame.layout.boxes) {
      if (b.kind === 'text') {
        this.lane(b.role).set(
          b.role,
          clampContent(frame.text[b.role] ?? '', LIMITS.upgradeChars, KEEP[b.role]),
          frame.onPageFailure,
        )
      } else if (b.kind === 'image') {
        this.image.set(b.role, frame.images[b.role] ?? emptyBitmap(b.w, b.h), frame.onPageFailure)
      }
    }
  }

  private requestPage(): void {
    if (this.pageBusy) {
      this.pageDirty = true
      return
    }
    this.pageBusy = true
    void this.runPage().finally(() => {
      this.pageBusy = false
      // show() calls made between runPage's last check and here only set pageDirty (e.g. from whenCreated().then).
      const d = this.desired
      if (this.pageDirty && !this.disposed && d && (!this.firstPage.created || d.layout.key !== this.shownKey))
        this.requestPage()
      else if (this.pageDirty && !this.disposed && d) this.pushContents(d)
      this.pageDirty = false
    })
  }

  private backoff(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        this.clock.clearTimeout(timer)
        this.endBackoff = null
        resolve()
      }
      const timer = this.clock.setTimeout(finish, ms)
      this.endBackoff = finish
    })
  }

  private async sendPage(read: () => Frame | null): Promise<boolean | 'dropped'> {
    try {
      if (this.bridge.sendLatestPage) {
        return await this.bridge.sendLatestPage(() => {
          const latest = read()
          return latest && pagePayload(latest.layout, latest.text)
        })
      }
      const frame = read()
      if (!frame) return 'dropped'
      if (!this.firstPage.created) {
        const r = await this.bridge.createStartUpPageContainer(createPayload(frame.layout, frame.text))
        return r === 'dropped' ? r : r === StartUpPageCreateResult.success
      }
      return await this.bridge.rebuildPageContainer(rebuildPayload(frame.layout, frame.text))
    } catch {
      return false
    }
  }

  private async runPage(): Promise<void> {
    let failedPortrait: Bitmap | undefined
    do {
      this.pageDirty = false
      let frame = this.desired
      if (!frame || this.disposed) return
      if (this.firstPage.created && frame.layout.key === this.shownKey) {
        this.pushContents(frame)
        continue
      }
      if (this.pageFailures >= 2) {
        await this.backoff(Math.min(PAGE_BACKOFF_MAX_MS, PAGE_BACKOFF_MS * (this.pageFailures - 1)))
        if (this.disposed) return
        // Retry with whatever is wanted now: a stream of new frames must not keep restarting the wait.
        this.pageDirty = false
        frame = this.desired
        if (!frame) return
        if (this.firstPage.created && frame.layout.key === this.shownKey) {
          this.pushContents(frame)
          continue
        }
      }
      // No upgrade may be in flight while containers are replaced (a late write would land in the
      // new page's container with the same id).
      for (const l of this.lanes()) l.pause()
      await Promise.all(this.lanes().map((l) => l.settled()))
      if (this.disposed) return
      // Account for exactly the frame handed to the SDK, including changes during a shared wait.
      let epoch = this.epoch
      const ok = await this.sendPage(() => {
        if (!this.desired || this.disposed) return null
        frame = this.desired
        epoch = this.epoch
        this.pageDirty = false
        return frame
      })
      if (this.disposed) return
      if (ok === 'dropped') {
        // Dropped while idle. Ownership will trigger a redraw, with no backoff.
        this.pageFailures = 0
        continue
      }
      if (ok) {
        failedPortrait = undefined
        // Invalidated while sending: the page may have been replaced again, so send it once more.
        this.shownKey = epoch === this.epoch ? frame.layout.key : null
        this.pageFailures = 0
        if (this.pageFailedReported) {
          this.pageFailedReported = false
          this.recovered('page')
        }
        const sent = rebuildContents(frame.layout, frame.text)
        const textRoles = new Set(frame.layout.boxes.filter((b): b is TextBox => b.kind === 'text').map((b) => b.role))
        // Lanes are created lazily: make one for every role on the new page so its rebuilt
        // content is known (and not sent again), and clear every other lane.
        for (const role of textRoles) this.lane(role).pause()
        for (const [role, l] of this.text) {
          l.forget()
          l.dropPending()
          if (textRoles.has(role)) l.markKnown(role, sent[role])
        }
        const imageRoles = new Set(
          frame.layout.boxes.filter((b): b is ImageBox => b.kind === 'image').map((b) => b.role),
        )
        // Images are never part of a rebuild payload: every image must be sent again.
        this.image.forget()
        this.image.dropPending((k) => imageRoles.has(k as ImageRole))
        // Each portrait page owns a new bitmap. A late failure for its predecessor
        // must not suppress the fallback if this image also fails.
        if (imageRoles.has('portrait')) {
          this.image.clearFailed('portrait')
          if (this.failedTargets.has('portrait')) this.recovered('portrait')
        }
        // A failed container that is not on the new page shows nothing stale any more.
        for (const t of [...this.failedTargets]) {
          if (t === 'page' || textRoles.has(t as TextRole) || imageRoles.has(t as ImageRole)) continue
          const lane = this.text.get(t as TextRole) ?? this.image
          lane.clearFailed(t)
          this.recovered(t)
        }
        for (const l of this.lanes()) l.resume()
        this.firstPage.confirm()
        const latest = this.desired ?? frame
        if (latest.layout.key === this.shownKey) this.pushContents(latest)
        else this.pageDirty = true
      } else {
        this.pageFailures++
        frame.onPageFailure?.()
        this.shownKey = null
        if (frame.images.portrait && failedPortrait === frame.images.portrait)
          this.o.onPortraitFailure?.(frame.images.portrait)
        failedPortrait = frame.images.portrait
        if (this.pageFailures >= 2 && !this.pageFailedReported) {
          this.pageFailedReported = true
          this.failed('page')
        }
        // Lanes stay paused: the lens still shows the old page, so writes would go astray.
        this.pageDirty = true // first failure: retry at once; later: with backoff
      }
    } while (this.pageDirty && !this.disposed)
  }
}
