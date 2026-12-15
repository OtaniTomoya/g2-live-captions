import {
  CreateStartUpPageContainer,
  type EvenHubEvent,
  ImageRawDataUpdateResult,
  RebuildPageContainer,
  StartUpPageCreateResult,
} from '@evenrealities/even_hub_sdk'
import { toLensInput } from './glasses/input'
import { type LensChange, PageCreation } from './glasses/renderer'
import { LifecycleController, type LifecycleDeps, type SessionBridge } from './lifecycle/controller'
import { TranslateController, type TranslateDeps } from './translate/controller'

/**
 * Bridge ownership (SPEC §17.4): one SDK bridge, one view per controller. The owner (main =
 * LifecycleController, or translate while its run is active) gets input and audio events and its
 * lens writes reach the SDK. A dropped page cannot confirm delivery or trigger backoff.
 * System events go to both, audioControl passes from both. The first
 * successful native create unlocks the glasses mic and turns later page calls into rebuilds. A new owner is told
 * (`onLensChange`) and its renderer redraws its whole page. Page calls wait until every SDK lens write
 * in flight (from either view) has settled, so an old owner's write never lands after the rebuild.
 */

export type Owner = 'main' | 'translate'

/** A controller's bridge: the SDK calls it uses plus the ownership signal (renderer invalidate). */
export interface HostView extends SessionBridge {
  onLensChange(cb: (change: LensChange) => void): () => void
}

type PageCall = Omit<CreateStartUpPageContainer, 'widgetId' | 'toJson'>

export class BridgeHost {
  private owner: Owner = 'main'
  private ownership = 0
  private readonly nativePage = new PageCreation()
  private pages: Promise<unknown> = Promise.resolve()
  private readonly handlers: Record<Owner, Set<(e: EvenHubEvent) => void>> = { main: new Set(), translate: new Set() }
  private readonly views: Record<Owner, Set<(change: LensChange) => void>> = { main: new Set(), translate: new Set() }
  private subscribed = false
  private exitOnly = false
  private exiting = false
  /** SDK lens writes (text/image upgrades) still in flight, from either view. */
  private readonly writes = new Set<Promise<unknown>>()

  constructor(
    private readonly sdk: SessionBridge,
    private ownerNow: () => Owner = () => 'main',
    private readonly waitForMic: (call: Promise<boolean>) => Promise<boolean> = (call) => call,
  ) {}

  /** Reuse the same SDK page after the startup error screen. */
  followTranslation(translate: TranslateController): void {
    this.ownerNow = () => (translate.holdsLens ? 'translate' : 'main')
    translate.subscribe(() => this.sync())
  }

  private listen(): void {
    if (this.subscribed) return
    this.sdk.onEvenHubEvent((e) => this.dispatch(e))
    this.subscribed = true
  }

  /** Discard session input until the controller's first successful page replaces the warning. */
  holdStartupInput(): () => void {
    this.exitOnly = true
    this.listen()
    return () => {
      this.exitOnly = false
    }
  }

  /** Re-reads the owner; on a change the new owner redraws its whole page. */
  sync(): Owner {
    const o = this.ownerNow()
    if (o !== this.owner) {
      const old = this.owner
      this.owner = o
      this.ownership++
      for (const cb of [...this.views[old]]) cb('released')
      for (const cb of [...this.views[o]]) cb('owned')
    }
    return o
  }

  view(who: Owner): HostView {
    const mine = () => this.sync() === who
    return {
      nativePage: this.nativePage,
      sendLatestPage: (read) => this.page(who, read),
      createStartUpPageContainer: async (c) => {
        const result = await this.page(who, () => c)
        if (result === 'dropped') return result
        return result ? StartUpPageCreateResult.success : StartUpPageCreateResult.invalid
      },
      rebuildPageContainer: (c) => this.page(who, () => c),
      textContainerUpgrade: async (c) => (mine() ? this.write(this.sdk.textContainerUpgrade(c)) : true),
      updateImageRawData: async (d) =>
        mine() ? this.write(this.sdk.updateImageRawData(d)) : ImageRawDataUpdateResult.success,
      audioControl: (open, source) => this.waitForMic(this.sdk.audioControl(open, source)),
      shutDownPageContainer: async (mode) => (mine() ? this.sdk.shutDownPageContainer(mode) : false),
      onEvenHubEvent: (cb) => {
        this.listen()
        this.handlers[who].add(cb)
        return () => this.handlers[who].delete(cb)
      },
      onLensChange: (cb) => {
        this.views[who].add(cb)
        return () => this.views[who].delete(cb)
      },
    }
  }

  private write<T>(p: Promise<T>): Promise<T> {
    this.writes.add(p)
    const done = () => this.writes.delete(p)
    p.then(done, done)
    return p
  }

  private dispatch(e: EvenHubEvent): void {
    if (this.exitOnly) {
      const input = toLensInput(e)
      if (!this.exiting && input?.kind === 'gesture' && input.gesture.kind === 'doubleClick') {
        this.exiting = true
        void this.sdk
          .shutDownPageContainer(1)
          .catch(() => false)
          .finally(() => {
            this.exiting = false
          })
      }
      return
    }
    const owner = this.sync()
    const all = !e.audioEvent && toLensInput(e)?.kind === 'lifecycle'
    for (const who of ['main', 'translate'] as const)
      if (all || who === owner) for (const h of [...this.handlers[who]]) h(e)
  }

  /** A queued page belongs to a single period of ownership, including its acknowledgment. */
  private page(who: Owner, read: () => PageCall | null): Promise<boolean | 'dropped'> {
    if (this.sync() !== who) return Promise.resolve('dropped')
    const period = this.ownership
    const current = () => this.sync() === who && period === this.ownership
    const run = async (): Promise<boolean | 'dropped'> => {
      if (!current()) return 'dropped'
      // No lens write in flight during a create/rebuild (SPEC §5.6), incl. the old owner's writes
      // sent before an owner change: otherwise they could land on the new page's containers.
      while (this.writes.size > 0) await Promise.allSettled([...this.writes])
      if (!current()) return 'dropped'
      const c = read()
      if (!c) return 'dropped'
      const data: PageCall = {
        ...(c.containerTotalNum !== undefined ? { containerTotalNum: c.containerTotalNum } : {}),
        ...(c.listObject ? { listObject: c.listObject } : {}),
        ...(c.textObject ? { textObject: c.textObject } : {}),
        ...(c.imageObject ? { imageObject: c.imageObject } : {}),
        ...(c.menuObject ? { menuObject: c.menuObject } : {}),
      }
      if (this.nativePage.created) return await this.sdk.rebuildPageContainer(new RebuildPageContainer(data))
      const ok =
        (await this.sdk.createStartUpPageContainer(new CreateStartUpPageContainer(data))) ===
        StartUpPageCreateResult.success
      if (ok) this.nativePage.confirm()
      return ok
    }
    const p = this.pages
      .then(run)
      .catch(() => false)
      .then((ok) => {
        // This native success precedes any later page, even if ownership changed during the call.
        if (ok === true) for (const cb of [...this.views[who === 'main' ? 'translate' : 'main']]) cb('replaced')
        return current() ? ok : ('dropped' as const)
      })
    this.pages = p
    return p
  }
}

/**
 * Full build wiring (SPEC §17): both controllers on one bridge. Translation owns the lens while
 * its run is active; main's glasses Start lists 翻訳 last; each refuses to start while the other runs.
 */
export function wireFull(
  bridge: SessionBridge | BridgeHost,
  mainDeps: Omit<LifecycleDeps, 'bridge' | 'translation'>,
  translateDeps: Omit<TranslateDeps, 'bridge' | 'refuse' | 'onSettingsStop' | 'startSignal'>,
): { host: BridgeHost; main: LifecycleController; translate: TranslateController } {
  let translate: TranslateController | undefined
  const host = bridge instanceof BridgeHost ? bridge : new BridgeHost(bridge)
  const main = new LifecycleController({
    ...mainDeps,
    bridge: host.view('main'),
    translation: {
      start: () => translate?.start('glasses') ?? Promise.resolve(),
      active: () => translate?.active ?? false,
    },
  })
  translate = new TranslateController({
    ...translateDeps,
    bridge: host.view('translate'),
    refuse: () => main.translationRefusal(),
    startSignal: () => main.startSignal,
    onSettingsStop: () => main.showSettingsMissing(),
  })
  host.followTranslation(translate)
  return { host, main, translate }
}
