import { readPreferences } from './backup-preferences'
import type { Settings } from './config'

export function applyPortablePreferences(settings: Settings, value: unknown): Settings {
  if (settings.privateMode) throw new Error('unavailable')
  const { portable } = readPreferences(value, settings)
  const { appearance, display, hub, scriptHidePaused, scriptDoubleExit } = portable
  return {
    ...settings,
    appearance,
    display: { ...settings.display, ...display },
    hub: { ...settings.hub, ...hub },
    scriptHidePaused,
    scriptDoubleExit,
  }
}
