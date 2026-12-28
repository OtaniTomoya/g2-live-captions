import { driveScope, googleClient } from '../google'
import { type Env, pairing } from '../pairing'

export { CalendarPair as DrivePair } from '../pair'

const worker = pairing(googleClient(driveScope))
type DriveEnv = Omit<Env, 'GOOGLE_CLIENT_ID' | 'GOOGLE_CLIENT_SECRET' | 'ENVELOPE_KEY'> & {
  DRIVE_CLIENT_ID: string
  DRIVE_CLIENT_SECRET: string
  DRIVE_ENVELOPE_KEY: string
}
export default {
  fetch(req: Request, env: DriveEnv) {
    return worker.fetch(req, {
      SERVICE_ORIGIN: env.SERVICE_ORIGIN,
      APP_ORIGIN: env.APP_ORIGIN,
      PAIRS: env.PAIRS,
      RATE: env.RATE,
      GOOGLE_CLIENT_ID: env.DRIVE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: env.DRIVE_CLIENT_SECRET,
      ENVELOPE_KEY: env.DRIVE_ENVELOPE_KEY,
    })
  },
}
