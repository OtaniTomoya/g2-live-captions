import { type PairBindings, providerPairing } from '../pairing'
import { type MicrosoftConfig, microsoftClient } from './client'

export { CalendarPair as OneDrivePair } from '../pair'

const service = providerPairing<MicrosoftConfig>({
  ...microsoftClient,
  provider: 'microsoft',
  configured: (env) => !!env.ONEDRIVE_CLIENT_ID && !!env.ONEDRIVE_CLIENT_SECRET,
})
type Bindings = PairBindings & Omit<MicrosoftConfig, 'ENVELOPE_KEY'> & { ONEDRIVE_ENVELOPE_KEY: string }
export default {
  fetch(request: Request, env: Bindings) {
    return service.fetch(request, {
      SERVICE_ORIGIN: env.SERVICE_ORIGIN,
      APP_ORIGIN: env.APP_ORIGIN,
      RATE: env.RATE,
      PAIRS: env.PAIRS,
      ONEDRIVE_CLIENT_ID: env.ONEDRIVE_CLIENT_ID,
      ONEDRIVE_CLIENT_SECRET: env.ONEDRIVE_CLIENT_SECRET,
      ENVELOPE_KEY: env.ONEDRIVE_ENVELOPE_KEY,
    })
  },
}
