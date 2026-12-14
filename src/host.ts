import {
  CreateStartUpPageContainer,
  type EvenHubEvent,
  ImageRawDataUpdateResult,
  RebuildPageContainer,
  StartUpPageCreateResult,
} from '@evenrealities/even_hub_sdk'
import { toLensInput } from './glasses/input'
import { LifecycleController, type LifecycleDeps, type SessionBridge } from './lifecycle/controller'
import { TranslateController, type TranslateDeps } from './translate/controller'

/**
 * Bridge ownership (SPEC §17.4): one SDK bridge, one view per controller. The owner (main =
 * LifecycleController, or translate while its run is active) gets input and audio events and its
 * lens writes reach the SDK; a non-owner's lens writes are dropped (reported as done, so its
 * renderer never backs off). System events go to both, audioControl passes from both. The first
 * page call creates the start-up page; every later one becomes a rebuild. A new owner is told
 * (`onOwned`) and its renderer redraws its whole page.
 */

export type Owner = 'main' | 'translate'

/** A controller's bridge: the SDK calls it uses plus the ownership signal (renderer invalidate). */
export interface HostView extends SessionBridge {
  onOwned(cb: () => void): () => void
}

type PageCall = Omit<CreateStartUpPageContainer, 'widgetId' | 'toJson'>

export class BridgeHost {
  private owner: Owner = 'main'
  private pageUp = false
  private pages: Promise<unknown> = Promise.resolve()
  private readonly handlers: Record<Owner, Set<(e: EvenHubEvent) => void>> = { main: new Set(), translate: new Set() }
  private readonly owned: Record<Owner, Set<() => void>> = { main: new Set(), translate: new Set() }
  private subscribed = false

  constructor(
    private readonly sdk: SessionBridge,
    private readonly ownerNow: () => Owner,
  ) {}

  /** Re-reads the owner; on a change the new owner redraws its whole page. */
  sync(): Owner {
    const o = this.ownerNow()
    if (o !== this.owner) {
      this.owner = o
      for (const cb of [...this.owned[o]]) cb()
    }
    return o
  }

  view(who: Owner): HostView {
    const mine = () => this.sync() === who
    return {
      createStartUpPageContainer: async (c) =>
        (await this.page(who, c)) ? StartUpPageCreateResult.success : StartUpPageCreateResult.invalid,
      rebuildPageContainer: (c) => this.page(who, c),
      textContainerUpgrade: async (c) => (mine() ? this.sdk.textContainerUpgrade(c) : true),
      updateImageRawData: async (d) => (mine() ? this.sdk.updateImageRawData(d) : ImageRawDataUpdateResult.success),
      audioControl: (open, source) => this.sdk.audioControl(open, source),
      shutDownPageContainer: async (mode) => (mine() ? this.sdk.shutDownPageContainer(mode) : false),
      onEvenHubEvent: (cb) => {
        if (!this.subscribed) {
          this.subscribed = true
          this.sdk.onEvenHubEvent((e) => this.dispatch(e))
        }
        this.handlers[who].add(cb)
        return () => this.handlers[who].delete(cb)
      },
      onOwned: (cb) => {
        this.owned[who].add(cb)
        return () => this.owned[who].delete(cb)
      },
    }
  }

  private dispatch(e: EvenHubEvent): void {
    const owner = this.sync()
    const all = !e.audioEvent && toLensInput(e)?.kind === 'lifecycle'
    for (const who of ['main', 'translate'] as const)
      if (all || who === owner) for (const h of [...this.handlers[who]]) h(e)
  }

  /** Page calls run one at a time; the owner is checked when the call's turn comes. */
  private page(who: Owner, c: PageCall): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      if (this.sync() !== who) return true
      const data: PageCall = {
        ...(c.containerTotalNum !== undefined ? { containerTotalNum: c.containerTotalNum } : {}),
        ...(c.listObject ? { listObject: c.listObject } : {}),
        ...(c.textObject ? { textObject: c.textObject } : {}),
        ...(c.imageObject ? { imageObject: c.imageObject } : {}),
        ...(c.menuObject ? { menuObject: c.menuObject } : {}),
      }
      if (this.pageUp) return await this.sdk.rebuildPageContainer(new RebuildPageContainer(data))
      const ok =
        (await this.sdk.createStartUpPageContainer(new CreateStartUpPageContainer(data))) ===
        StartUpPageCreateResult.success
      if (ok) this.pageUp = true
      return ok
    }
    const p = this.pages.then(run).catch(() => false)
    this.pages = p
    return p
  }
}

/**
 * Full build wiring (SPEC §17): both controllers on one bridge. Translation owns the lens while
 * its run is active; main's glasses Start lists 翻訳 last; each refuses to start while the other runs.
 */
export function wireFull(
  bridge: SessionBridge,
  mainDeps: Omit<LifecycleDeps, 'bridge' | 'translation'>,
  translateDeps: Omit<TranslateDeps, 'bridge' | 'refuse'>,
): { host: BridgeHost; main: LifecycleController; translate: TranslateController } {
  let translate: TranslateController | undefined
  const host = new BridgeHost(bridge, () => (translate?.getTranslateState().running ? 'translate' : 'main'))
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
  })
  translate.subscribe(() => host.sync())
  return { host, main, translate }
}
