import {
  AudioEvent,
  type EvenHubEvent,
  List_ItemEvent,
  MenuItemClickEvent,
  OsEventTypeList,
  Sys_ItemEvent,
  Text_ItemEvent,
} from '@evenrealities/even_hub_sdk'
import { describe, expect, it } from 'vitest'
import { toLensInput } from '../src/glasses/input'

const text = (eventType?: number): EvenHubEvent => ({
  textEvent: new Text_ItemEvent(eventType === undefined ? {} : { eventType }),
})
const sys = (eventType?: number): EvenHubEvent => ({
  sysEvent: new Sys_ItemEvent(eventType === undefined ? {} : { eventType }),
})

describe('toLensInput (SPEC §2, §5.4)', () => {
  it('missing eventType = CLICK (text, sys)', () => {
    expect(toLensInput(text())).toEqual({ kind: 'gesture', gesture: { kind: 'click' } })
    expect(toLensInput(sys())).toEqual({ kind: 'gesture', gesture: { kind: 'click' } })
  })

  it('maps scroll, double click and long-press start', () => {
    expect(toLensInput(text(OsEventTypeList.CLICK_EVENT))?.kind).toBe('gesture')
    expect(toLensInput(text(OsEventTypeList.SCROLL_TOP_EVENT))).toEqual({
      kind: 'gesture',
      gesture: { kind: 'scrollUp' },
    })
    expect(toLensInput(sys(OsEventTypeList.SCROLL_BOTTOM_EVENT))).toEqual({
      kind: 'gesture',
      gesture: { kind: 'scrollDown' },
    })
    expect(toLensInput(text(OsEventTypeList.DOUBLE_CLICK_EVENT))).toEqual({
      kind: 'gesture',
      gesture: { kind: 'doubleClick' },
    })
    expect(toLensInput(sys(OsEventTypeList.LONG_PRESS_EVENT))).toEqual({
      kind: 'gesture',
      gesture: { kind: 'longPress' },
    })
  })

  it('ignores long-press release, IMU and audio frames', () => {
    expect(toLensInput(sys(OsEventTypeList.LONG_PRESS_RELEASE_EVENT))).toBeNull()
    expect(toLensInput(sys(OsEventTypeList.IMU_DATA_REPORT))).toBeNull()
    expect(toLensInput({ sysEvent: new Sys_ItemEvent({ imuData: { x: 1, y: 2, z: 3 } as never }) })).toBeNull()
    expect(toLensInput({ audioEvent: new AudioEvent({ audioPcm: new Uint8Array(4) }) })).toBeNull()
    expect(toLensInput({})).toBeNull()
  })

  it('unknown event types are ignored, never treated as a click', () => {
    expect(toLensInput({ textEvent: { eventType: 'WHATEVER' } as never })).toBeNull()
    expect(toLensInput({ textEvent: { eventType: 42 } as never })).toBeNull()
  })

  it('string event types from the host are accepted', () => {
    expect(toLensInput({ textEvent: { eventType: 'DOUBLE_CLICK_EVENT' } as never })).toEqual({
      kind: 'gesture',
      gesture: { kind: 'doubleClick' },
    })
  })

  it('system events 4–7 pass through as lifecycle', () => {
    expect(toLensInput(sys(4))).toEqual({ kind: 'lifecycle', event: 'foregroundEnter' })
    expect(toLensInput(sys(5))).toEqual({ kind: 'lifecycle', event: 'foregroundExit' })
    expect(toLensInput(sys(6))).toEqual({ kind: 'lifecycle', event: 'abnormalExit' })
    expect(toLensInput(sys(7))).toEqual({ kind: 'lifecycle', event: 'systemExit' })
    expect(toLensInput(text(4))).toEqual({ kind: 'lifecycle', event: 'foregroundEnter' })
  })

  it('list click carries the selected item index and name', () => {
    expect(
      toLensInput({ listEvent: new List_ItemEvent({ currentSelectItemIndex: 2, currentSelectItemName: '要約' }) }),
    ).toEqual({ kind: 'gesture', gesture: { kind: 'click', listIndex: 2, listName: '要約' } })
    expect(toLensInput({ listEvent: new List_ItemEvent({}) })).toEqual({ kind: 'gesture', gesture: { kind: 'click' } })
    expect(
      toLensInput({
        listEvent: new List_ItemEvent({ eventType: OsEventTypeList.DOUBLE_CLICK_EVENT, currentSelectItemIndex: 1 }),
      }),
    ).toEqual({ kind: 'gesture', gesture: { kind: 'doubleClick' } })
  })

  it('OS contextual menu clicks pass through with a valid id only', () => {
    expect(toLensInput({ menuItemClickEvent: new MenuItemClickEvent({ itemID: 3 }) })).toEqual({
      kind: 'osMenu',
      itemId: 3,
    })
    expect(toLensInput({ menuItemClickEvent: new MenuItemClickEvent({}) })).toBeNull()
  })
})
