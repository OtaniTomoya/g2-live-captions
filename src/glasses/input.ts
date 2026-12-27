import { type EvenHubEvent, normalizeLooseKey, OsEventTypeList } from '@evenrealities/even_hub_sdk'

/**
 * Maps a bridge event to a lens input (SPEC §2 input, §5.4). Pure.
 *
 * - A missing or null eventType means CLICK (the host omits zero values).
 * - LONG_PRESS: only the start (9) counts; the release (10) is ignored.
 * - System events 4–7 (foreground enter/exit, abnormal exit, system exit) pass through as
 *   lifecycle inputs for the lifecycle module (SPEC §10).
 * - Audio frames and IMU reports are not inputs (null). Unknown event types are ignored, never
 *   treated as a click.
 * - List CLICK carries the selected item (index and/or name) of the native list widget.
 */

export type Gesture =
  | { readonly kind: 'click'; readonly listIndex?: number; readonly listName?: string }
  | { readonly kind: 'scrollUp' }
  | { readonly kind: 'scrollDown' }
  | { readonly kind: 'doubleClick' }
  | { readonly kind: 'longPress' }

export type LifecycleEvent = 'foregroundEnter' | 'foregroundExit' | 'abnormalExit' | 'systemExit'

export type LensInput =
  | { readonly kind: 'gesture'; readonly gesture: Gesture }
  | { readonly kind: 'lifecycle'; readonly event: LifecycleEvent }
  /** OS contextual menu item (SPEC §15: how it opens is unknown; not used by the app yet). */
  | { readonly kind: 'osMenu'; readonly itemId: number }

function normalizeType(raw: unknown): OsEventTypeList | null | undefined {
  if (raw === undefined || raw === null) return null // missing = CLICK
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 0 && raw <= 10 ? raw : undefined
  return OsEventTypeList.fromJson(raw)
}

// The SDK can drop unknown types and coerce malformed selection fields to zero or undefined.
// Compare every supplied spelling with the decoded field before allowing the omitted-zero fallback.
function validClick({ listEvent: list, jsonData }: EvenHubEvent): boolean {
  const index = list?.currentSelectItemIndex
  if (index !== undefined && (!Number.isInteger(index) || index < 0)) return false
  const name = list?.currentSelectItemName
  if (name !== undefined && typeof name !== 'string') return false
  for (const [key, value] of Object.entries(jsonData ?? {})) {
    if (value === undefined) continue
    const field = normalizeLooseKey(key)
    if (field === 'eventtype') {
      if (value !== null && value !== '0' && normalizeType(value) !== OsEventTypeList.CLICK_EVENT) return false
      continue
    }
    if (!list) continue
    switch (field) {
      case 'containerid':
      case 'currentselectitemindex':
        if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return false
        if (Number(value) !== (field === 'containerid' ? list.containerID : index)) return false
        break
      case 'containername':
        if (value !== list.containerName) return false
        break
      case 'currentselectitemname':
        if (index === undefined && value !== name) return false
        break
    }
  }
  return true
}

function fromType(raw: unknown, source: EvenHubEvent): LensInput | null {
  const t = normalizeType(raw)
  if (t === undefined) return null
  switch (t) {
    case null:
    case OsEventTypeList.CLICK_EVENT: {
      const g: { kind: 'click'; listIndex?: number; listName?: string } = { kind: 'click' }
      if (!validClick(source)) return null
      const list = source.listEvent
      if (list?.currentSelectItemIndex !== undefined) g.listIndex = list.currentSelectItemIndex
      if (list?.currentSelectItemName !== undefined) g.listName = list.currentSelectItemName
      return { kind: 'gesture', gesture: g }
    }
    case OsEventTypeList.SCROLL_TOP_EVENT:
      return { kind: 'gesture', gesture: { kind: 'scrollUp' } }
    case OsEventTypeList.SCROLL_BOTTOM_EVENT:
      return { kind: 'gesture', gesture: { kind: 'scrollDown' } }
    case OsEventTypeList.DOUBLE_CLICK_EVENT:
      return { kind: 'gesture', gesture: { kind: 'doubleClick' } }
    case OsEventTypeList.LONG_PRESS_EVENT:
      return { kind: 'gesture', gesture: { kind: 'longPress' } }
    case OsEventTypeList.FOREGROUND_ENTER_EVENT:
      return { kind: 'lifecycle', event: 'foregroundEnter' }
    case OsEventTypeList.FOREGROUND_EXIT_EVENT:
      return { kind: 'lifecycle', event: 'foregroundExit' }
    case OsEventTypeList.ABNORMAL_EXIT_EVENT:
      return { kind: 'lifecycle', event: 'abnormalExit' }
    case OsEventTypeList.SYSTEM_EXIT_EVENT:
      return { kind: 'lifecycle', event: 'systemExit' }
    default:
      return null // IMU_DATA_REPORT, LONG_PRESS_RELEASE_EVENT
  }
}

export function ringRelease(e: EvenHubEvent) {
  if (e.audioEvent || e.menuItemClickEvent || e.listEvent || e.sysEvent?.imuData) return false
  if (e.textEvent && e.sysEvent) return false
  for (const [field, value] of Object.entries(e.jsonData ?? {})) {
    if (normalizeLooseKey(field) === 'eventtype' && normalizeType(value) !== OsEventTypeList.LONG_PRESS_RELEASE_EVENT)
      return false
  }
  return normalizeType((e.textEvent ?? e.sysEvent)?.eventType) === OsEventTypeList.LONG_PRESS_RELEASE_EVENT
}

export function toLensInput(e: EvenHubEvent): LensInput | null {
  if (e.audioEvent) return null
  if (e.menuItemClickEvent) {
    const id = e.menuItemClickEvent.itemID
    return typeof id === 'number' && Number.isInteger(id) && id > 0 ? { kind: 'osMenu', itemId: id } : null
  }
  if (e.listEvent) return fromType(e.listEvent.eventType, e)
  if (e.textEvent) return fromType(e.textEvent.eventType, e)
  if (e.sysEvent) return e.sysEvent.imuData ? null : fromType(e.sysEvent.eventType, e)
  return null
}
