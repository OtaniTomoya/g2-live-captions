import { calendarScope, googleClient } from './google'
import { pairing } from './pairing'

export { CalendarPair } from './pair'
export type { Env } from './pairing'
export default pairing(googleClient(calendarScope))
