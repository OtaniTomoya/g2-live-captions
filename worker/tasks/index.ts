import { googleClient, tasksScope } from '../google'
import { type Env, pairing } from '../pairing'

export { CalendarPair as TasksPair } from '../pair'

const worker = pairing(googleClient(tasksScope))
type TasksEnv = Omit<Env, 'GOOGLE_CLIENT_ID' | 'GOOGLE_CLIENT_SECRET' | 'ENVELOPE_KEY'> & {
  TASKS_CLIENT_ID: string
  TASKS_CLIENT_SECRET: string
  TASKS_ENVELOPE_KEY: string
}
export default {
  fetch(req: Request, env: TasksEnv) {
    return worker.fetch(req, {
      SERVICE_ORIGIN: env.SERVICE_ORIGIN,
      APP_ORIGIN: env.APP_ORIGIN,
      PAIRS: env.PAIRS,
      RATE: env.RATE,
      GOOGLE_CLIENT_ID: env.TASKS_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: env.TASKS_CLIENT_SECRET,
      ENVELOPE_KEY: env.TASKS_ENVELOPE_KEY,
    })
  },
}
