import type { homeState } from './home-state'
export type Device = NonNullable<ReturnType<typeof homeState>>
type Option = { label: string; service: string; mode?: string; code?: 'number' | 'text' }
export const modes = {
  heat: '暖房',
  cool: '冷房',
  heat_cool: '冷暖房',
  auto: '自動',
  dry: '除湿',
  fan_only: '送風',
  off: 'オフ',
}
export function choices({ domain, state, features, climate, alarm, position, lockFormat }: Device) {
  const rows: Option[] = []
  const add = (service: string, label: string, feature = 0) => {
    if (!feature || (features & feature) !== 0) rows.push({ service, label })
  }
  switch (domain) {
    case 'light':
    case 'switch':
    case 'fan':
      if (state === 'off') add('turn_on', 'オンにする', domain === 'fan' ? 32 : 0)
      if (state === 'on') add('turn_off', 'オフにする', domain === 'fan' ? 16 : 0)
      break
    case 'cover':
      if (state === 'closed' || (state === 'open' && position != null && position < 100)) add('open_cover', '開ける', 1)
      if (state === 'open') add('close_cover', '閉める', 2)
      if (state === 'opening' || state === 'closing') add('stop_cover', '停止する', 8)
      break
    case 'media_player':
      if (state === 'off') add('turn_on', '電源を入れる', 128)
      else {
        add('turn_off', '電源を切る', 256)
        if (state === 'playing') add('media_pause', '一時停止する', 1)
        if (state === 'paused' || state === 'idle') add('media_play', '再生する', 16384)
      }
      break
    case 'lock':
      if (state === 'locked') add('unlock', '解錠する')
      if (state === 'unlocked') add('lock', '施錠する')
      if (lockFormat && rows[0]) rows[0].code = 'text'
      break
    case 'alarm_control_panel':
      if (state === 'disarmed') {
        add('alarm_arm_home', '在宅警戒を開始', 1)
        add('alarm_arm_away', '外出警戒を開始', 2)
        add('alarm_arm_night', '夜間警戒を開始', 4)
      } else if (state.startsWith('armed_') || state === 'triggered' || state === 'pending')
        add('alarm_disarm', '警戒を解除')
      if (alarm?.code_format && (state !== 'disarmed' || alarm.code_arm_required !== false))
        for (const row of rows) row.code = alarm.code_format
      break
    case 'script':
      if (state === 'off') add('turn_on', 'スクリプトを実行')
      break
    case 'climate':
      if (!climate) break
      for (const mode of new Set(climate.hvac_modes))
        if (mode !== state) rows.push({ mode, label: modes[mode] + 'にする', service: 'set_hvac_mode' })
      if (
        ['heat', 'cool', 'auto'].includes(state) &&
        climate.temperature != null &&
        climate.min_temp != null &&
        climate.max_temp != null &&
        climate.min_temp < climate.max_temp
      )
        add('set_temperature', '目標温度を変更', 1)
  }
  return rows
}
