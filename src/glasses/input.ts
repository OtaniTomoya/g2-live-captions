import type { EvenHubEvent } from '@evenrealities/even_hub_sdk'

export type Action =
  | { readonly kind: 'ask' }
  | { readonly kind: 'nextPreset' }
  | { readonly kind: 'prevPreset' }
  | { readonly kind: 'toggleMic' }
  | { readonly kind: 'exit' }

/**
 * Pure: maps a bridge event to an app action (or null).
 *  click → ask (or cancel if answering — decided by the caller)
 *  scroll top / bottom → prev / next preset
 *  long press start → toggleMic (release ignored)
 *  double click → exit
 * Missing eventType means CLICK (host may omit zero values). Audio events → null.
 */
export function toAction(_event: EvenHubEvent): Action | null {
  throw new Error('not implemented')
}
