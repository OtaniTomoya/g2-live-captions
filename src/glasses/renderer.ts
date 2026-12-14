import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import type { Region } from './layout'

/**
 * Pure: wraps `text` to the region's inner width (via @evenrealities/pretext) and keeps the
 * LAST lines that fit (newest at bottom). Returns content ready for a text container, within
 * the SDK char limits.
 */
export function fitTail(_text: string, _region: Region): string {
  throw new Error('not implemented')
}

/** Pure: same, but keeps the FIRST lines (for an AI answer read top-down) and marks truncation. */
export function fitHead(_text: string, _region: Region): string {
  throw new Error('not implemented')
}

/**
 * Owns the glasses page. Coalesces updates per region and sends at most one
 * textContainerUpgrade per region every `minIntervalMs`; skips sends whose content is
 * unchanged. Serialises bridge calls (no overlapping sends).
 */
export class GlassesRenderer {
  constructor(_bridge: EvenAppBridge, _minIntervalMs: number = 250) {}

  /** createStartUpPageContainer with REGIONS. Must succeed before glasses mic can open. */
  async createPage(): Promise<void> {
    throw new Error('not implemented')
  }
  setCaption(_finals: readonly string[], _partial: string): void {
    throw new Error('not implemented')
  }
  /** Status line (region STATUS). Fed only from pickStatus(); never from AI output. */
  setStatus(_text: string): void {
    throw new Error('not implemented')
  }
  setAi(_text: string): void {
    throw new Error('not implemented')
  }
  dispose(): void {
    throw new Error('not implemented')
  }
}
