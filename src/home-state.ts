import { z } from 'zod'

const toggle = z.enum(['on', 'off'])
const domains = {
  light: toggle,
  switch: toggle,
  cover: z.enum(['open', 'closed', 'opening', 'closing']),
  fan: toggle,
  media_player: z.enum(['off', 'on', 'idle', 'playing', 'paused', 'standby', 'buffering']),
  climate: z.enum(['off', 'heat', 'cool', 'heat_cool', 'auto', 'dry', 'fan_only']),
  lock: z.enum(['locked', 'unlocked', 'locking', 'unlocking', 'jammed', 'opening', 'open']),
  alarm_control_panel: z.enum([
    'disarmed',
    'armed_home',
    'armed_away',
    'armed_night',
    'armed_vacation',
    'armed_custom_bypass',
    'pending',
    'arming',
    'disarming',
    'triggered',
  ]),
  script: toggle,
}
export const homeEntity = z
  .string()
  .max(128)
  .regex(/^[a-z_]+\.[a-z0-9]+(?:_[a-z0-9]+)*$/)
  .refine((value) => {
    const [domain, id] = value.split('.')
    return !!domain && Object.hasOwn(domains, domain) && id !== 'all' && id !== 'none'
  })
const modes = z.enum(['off', 'heat', 'cool', 'heat_cool', 'auto', 'dry', 'fan_only'])
const hvac = z.object({
  hvac_modes: z.array(modes).max(10).catch([]),
  min_temp: z.number().optional(),
  max_temp: z.number().optional(),
  target_temp_step: z.number().positive().optional(),
  temperature: z.number().nullish(),
})
const alarm = z.object({ code_arm_required: z.boolean().optional(), code_format: z.enum(['number', 'text']).nullish() })
const cover = z.object({
  current_position: z.number().min(0).max(100).nullish(),
  device_class: z.string().max(64).optional(),
})
// Only compare format strings for freshness. Never run a server-supplied pattern.
const lock = z.object({ code_format: z.string().max(512).nullish() })
const response = z.object({
  entity_id: homeEntity,
  last_changed: z.iso.datetime({ offset: true }).optional(),
  state: z.string().max(32),
  attributes: z.looseObject({
    supported_features: z.number().int().nonnegative().optional(),
    entity_id: z.unknown().optional(),
  }),
})
export function homeState(entity: string, raw: unknown) {
  const result = response.safeParse(raw)
  if (!result.success || result.data.entity_id !== entity) return
  const { attributes, state } = result.data
  if (attributes.entity_id !== undefined) return
  const domain = entity.split('.')[0] as keyof typeof domains
  const known = domains[domain].safeParse(state)
  const blind = cover.safeParse(domain === 'cover' ? attributes : {})
  const climate = hvac.safeParse(domain === 'climate' ? attributes : {})
  const panel = alarm.safeParse(domain === 'alarm_control_panel' ? attributes : {})
  const key = lock.safeParse(domain === 'lock' ? attributes : {})
  if (!known.success || !blind.success || !climate.success || !panel.success || !key.success) return
  return {
    position: blind.data.current_position,
    lockFormat: key.data.code_format,
    climate: domain === 'climate' ? climate.data : undefined,
    alarm: domain === 'alarm_control_panel' ? panel.data : undefined,
    changed: result.data.last_changed,
    domain,
    state: known.data,
    features: attributes.supported_features ?? 0,
    sensitive:
      domain === 'lock' ||
      domain === 'alarm_control_panel' ||
      domain === 'script' ||
      (domain === 'cover' && !['blind', 'curtain', 'shade', 'shutter'].includes(blind.data.device_class ?? '')),
  }
}
