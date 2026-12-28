import { browserChannel, type ChannelStatus } from '../browser-channel'
import { tabIntake } from './tab-intake'

type Options = Parameters<typeof tabIntake>[0] & {
  update: (state: ChannelStatus) => void
}

export function joinTab(socket: WebSocket, origin: string, code: string | null, options: Options) {
  let closed = false
  let channel: ReturnType<typeof browserChannel> | undefined
  const valid = () => !closed && !!options.epochs()
  const receiver = tabIntake({
    ...options,
    ended(uncertain) {
      closed = true
      channel?.close()
      options.ended(uncertain)
    },
  })
  function stop() {
    receiver.stop()
  }
  channel = browserChannel(
    socket,
    origin,
    { kind: 'phone', code, media: 'audio', audio: receiver.audio },
    valid,
    (stage) => {
      if (stage.kind === 'ended') stop()
      else if (valid()) options.update(stage)
    },
  )
  // browserChannel suppresses UI callbacks after a validity change. Even
  // before the first frame we still need to release the pairing owner.
  if (channel.signal.aborted || !valid()) stop()
  else channel.signal.addEventListener('abort', stop, { once: true })
  return {
    stop,
    approve(compare: string) {
      if (valid()) channel?.approve(compare)
      else stop()
    },
  }
}
