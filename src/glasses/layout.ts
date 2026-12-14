/** Screen regions. 576x288, line height 27 px (from Even Hub docs). */
export const SCREEN = { width: 576, height: 288, lineHeight: 27 } as const

export interface Region {
  readonly id: number
  readonly name: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly padding: number
  readonly border: number
  readonly captureInput: boolean
}

export const CAPTION: Region = {
  id: 1,
  name: 'cap',
  x: 0,
  y: 0,
  width: 576,
  height: 143,
  padding: 4,
  border: 0,
  captureInput: true,
}
/** One persistent status line, separate from the AI pane so failures stay visible. */
export const STATUS: Region = {
  id: 3,
  name: 'status',
  x: 0,
  y: 145,
  width: 576,
  height: 31,
  padding: 2,
  border: 0,
  captureInput: false,
}
export const AI: Region = {
  id: 2,
  name: 'ai',
  x: 0,
  y: 178,
  width: 576,
  height: 110,
  padding: 4,
  border: 1,
  captureInput: false,
}
export const REGIONS: readonly Region[] = [CAPTION, STATUS, AI]

/** Inner text width after padding and border on both sides. */
export function innerWidth(r: Region): number {
  return r.width - 2 * (r.padding + r.border)
}

/** How many whole lines fit in the region. */
export function maxLines(r: Region): number {
  return Math.floor((r.height - 2 * (r.padding + r.border)) / SCREEN.lineHeight)
}
