import type { Settings, ValidationIssue } from '../config'

/**
 * Phone-side settings form. Key inputs are type=password with autocomplete=off and are never
 * echoed back in full (only "設定済み" / "未設定"). Saving validates first.
 */
export function mountSettingsForm(
  _root: HTMLElement,
  _initial: Settings,
  _onSave: (next: Settings) => Promise<ValidationIssue[]>,
): { setStatus(text: string): void; dispose(): void } {
  throw new Error('not implemented')
}
