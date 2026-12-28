import { browserChannel, type ChannelStatus } from '../src/browser-channel'
import { browserKey } from '../src/browser-protocol'
import { preparePhoto } from '../src/chat-photo'
import { captureTabAudio } from './tab-audio'

declare const __BROWSER_AUDIO__: boolean

import { bindScreen, eligible, type ScreenTarget } from './capture'

declare const __BROWSER_EMAIL__: boolean
declare const __BROWSER_RELAY__: string
const endpoint = __BROWSER_RELAY__
const el = (id: string) => document.getElementById(id)!
const button = (id: string) => el(id) as HTMLButtonElement
const key = el('key') as HTMLInputElement
const preview = el('preview') as HTMLImageElement
const capture = button('capture'),
  send = button('send'),
  approve = button('approve')
const status = (text: string) => {
  el('status').textContent = text
}
el('host').textContent = new URL(endpoint).hostname
let session: ReturnType<typeof browserChannel> | undefined
let attempt: ReturnType<typeof bindScreen> | undefined
let objectUrl = '',
  compare = '',
  generation = 0,
  ready = false,
  received = false,
  transmitting = false
let monitoredWindow: number | undefined, monitoredTab: number | undefined

const audio = el('audio') as HTMLInputElement
const consent = el('consent') as HTMLInputElement
const begin = button('begin')
let voice = false
let recording: AbortController | undefined
audio.checked = false
if (__BROWSER_AUDIO__) {
  el('purpose').hidden = false
  document.title = el('setup').closest('main')!.querySelector('h1')!.textContent = '画面・タブ音声をスマホに送る'
}
let checking: AbortController | undefined
let approvedTab: ScreenTarget | undefined
function clearConsent() {
  checking?.abort()
  checking = undefined
  approvedTab = undefined
  consent.checked = false
  begin.disabled = true
}
if (__BROWSER_AUDIO__)
  consent.onchange = async () => {
    if (!voice || !ready || recording || document.hidden) return clearConsent()
    if (!consent.checked) {
      clearConsent()
      status('開始前に参加者の同意を確認してください。')
      return
    }
    const control = new AbortController()
    checking = control
    const reject = () => {
      if (checking !== control) return
      clearConsent()
      status('対象を確認できません。送信したいタブで拡張アイコンを押して再度同意してください。')
    }
    const deadline = setTimeout(reject, 10000)
    control.signal.addEventListener('abort', () => clearTimeout(deadline), { once: true })
    try {
      const target = await inspect(control.signal)
      eligible(target)
      if (checking !== control) return
      approvedTab = target
      begin.disabled = false
      status('対象を確認しました。開始するとこのタブの音声を送信します。')
    } catch {
      reject()
    } finally {
      clearTimeout(deadline)
    }
  }
function stopAudio() {
  const active = recording
  recording = undefined
  active?.abort()
  clearConsent()
}
if (__BROWSER_AUDIO__)
  begin.onclick = async () => {
    const client = session
    const approved = approvedTab
    if (!approved || !client || !voice || !ready || recording || !consent.checked || document.hidden) return
    const control = new AbortController()
    recording = control
    const valid = () => recording === control && session === client && ready && !document.hidden
    const failed = () => {
      if (recording !== control) return
      stopAudio()
      client.close()
      status('音声を送信できません。通常のHTTPSページで拡張アイコンを押し、接続し直してください。')
    }
    clearConsent()
    el('listen').hidden = true
    status('このタブの音声を準備しています。')
    const deadline = setTimeout(failed, 10000)
    const cancel = () => clearTimeout(deadline)
    control.signal.addEventListener('abort', cancel, { once: true })
    try {
      const target = await inspect(control.signal)
      eligible(target)
      if (
        !valid() ||
        target.tabId !== approved.tabId ||
        target.windowId !== approved.windowId ||
        target.url !== approved.url
      )
        return failed()
      const allowed = async () => {
        if (!valid()) return false
        const t = await inspect(control.signal)
        eligible(t)
        return valid() && t.tabId === target.tabId && t.windowId === target.windowId && t.url === target.url
      }
      cancel()
      control.signal.removeEventListener('abort', cancel)
      captureTabAudio(
        target.tabId,
        control.signal,
        valid,
        (pcm, offset) => client.audio(pcm, offset, allowed),
        () => status('タブ音声を送信中です。タブを切り替えると終了します。'),
        failed,
      )
    } catch {
      failed()
    }
  }
function discard() {
  attempt?.revoke()
  attempt = undefined
  monitoredWindow = monitoredTab = undefined
  send.onclick = null
  preview.removeAttribute('src')
  if (objectUrl) URL.revokeObjectURL(objectUrl)
  objectUrl = ''
  el('review').hidden = true
  capture.disabled = !ready
}
function invalidate() {
  if (voice && ready) {
    if (checking) status('対象が変わりました。もう一度同意を確認してください。')
    clearConsent()
    if (recording) {
      stopAudio()
      session?.close()
      status('対象が変わったためタブ音声の送信を終了しました。')
    }
    return
  }
  if (!attempt) return
  discard()
  if (transmitting) session?.close()
  else status('撮影対象が変わったため画像を破棄しました。対象のタブで撮影し直してください。')
}
let awaitingMail = false
function update(s: ChannelStatus) {
  if (s.kind === 'mailSent') awaitingMail = false
  el('invite').hidden = s.kind !== 'mailPair'
  el('match').hidden = s.kind !== 'offer' && s.kind !== 'verify'
  el('value').textContent = compare = ''
  approve.hidden = s.kind !== 'verify'
  ready = s.kind === 'ready'
  el('listen').hidden = !voice || !ready
  button('stop').textContent = voice && ready ? '音声送信と接続を終了' : '接続を終了'
  capture.disabled = !ready
  el('screen').hidden = voice || (!ready && s.kind !== 'busy')
  switch (s.kind) {
    case 'mailOpen':
      status('60秒以内にスマホの「メールで接続」を押してください。')
      break
    case 'mailPair':
      status('スマホから接続の申し込みがありました。心当たりがなければ接続を終了してください。')
      break
    case 'sendingMail':
      status('確認メールを送信しています。')
      break
    case 'mailSent':
      status(
        'このパネルとスマホを開いたまま、5分以内にPCの別ウィンドウでメールのリンクを開き、接続を確認してください。',
      )
      break
    case 'exchanging':
      status('照合番号を準備しています。')
      break
    case 'offer':
      el('label').textContent = '接続コード'
      el('value').textContent = s.code
      status('60秒以内にスマホにコードを入力してください。')
      break
    case 'verify':
      compare = s.compare
      el('label').textContent = '照合番号'
      el('value').textContent = compare.match(/.{4}/g)!.join(' ')
      status('スマホと全32桁を照合してください。違う場合は接続を終了してください。')
      break
    case 'waiting':
      status('スマホ側の承認を待っています。')
      break
    case 'ready':
      if (voice) {
        clearConsent()
        status('接続しました。送信したいタブで拡張アイコンを押し、同意を確認してから開始してください。')
        break
      }
      received = s.received > 0
      transmitting = false
      discard()
      status(s.received ? 'スマホが画像を受け取りました。' : '接続しました。撮影前にタブを確認してください。')
      break
    case 'busy':
      status('スマホで画像を確認してください。受領を待っています。')
      break
    case 'ended':
      stopAudio()
      generation++
      session = undefined
      transmitting = false
      discard()
      el('setup').hidden = false
      el('stop').hidden = true
      if (voice && !awaitingMail) {
        status(
          s.uncertain
            ? 'タブ音声の接続が終了しました。最後の音声が届いたか不明です。'
            : 'タブ音声の接続が終了しました。再開するには接続し直してください。',
        )
        break
      }
      status(
        s.uncertain
          ? '画像を受け取ったか不明です。再送前にスマホを確認してください。'
          : received
            ? 'スマホが画像を受け取りました。接続が終了しました。'
            : awaitingMail
              ? '招待を完了できませんでした。送信は1分に1回、24時間に10回までです。中継先とキーを確認するか、コードで接続してください。'
              : '接続が終了しました。再接続するには中継先とキーを確認してください。',
      )
  }
}
function start(mail: boolean) {
  if (session || document.hidden) return
  const credential = key.value
  key.value = ''
  if (!browserKey.safeParse(credential).success) return status('中継専用キーの形式を確認してください。')
  monitoredWindow = monitoredTab = undefined
  voice = __BROWSER_AUDIO__ && audio.checked
  audio.checked = false
  awaitingMail = mail
  received = false
  const id = ++generation
  el('setup').hidden = true
  el('stop').hidden = false
  status('中継に接続しています。')
  try {
    const client = browserChannel(
      new WebSocket(endpoint),
      endpoint.replace(/^wss:/, 'https:').slice(0, -'/browser'.length),
      { kind: 'browser', key: credential, mail, ...(voice ? { media: 'audio' as const } : {}) },
      () => id === generation,
      update,
    )
    if (id === generation) session = client
  } catch {
    update({ kind: 'ended', uncertain: false })
  }
}
button('start').onclick = () => start(false)
if (__BROWSER_EMAIL__) {
  button('mail').hidden = false
  button('mail').onclick = () => start(true)
  button('deliver').onclick = () => {
    if (!document.hidden && !el('invite').hidden) session?.invite()
  }
}
button('stop').onclick = () => session?.close()
approve.onclick = () => session?.approve(compare)
button('discard').onclick = () => {
  discard()
  status('画像を破棄しました。')
}

async function inspect(signal: AbortSignal): Promise<ScreenTarget> {
  const win = await chrome.windows.getCurrent()
  signal.throwIfAborted()
  if (!win.focused || win.id === undefined || win.incognito || document.hidden) throw Error()
  monitoredWindow = win.id
  const [tab] = await chrome.tabs.query({ windowId: win.id, active: true })
  signal.throwIfAborted()
  if (!tab?.url || tab.id === undefined || tab.windowId !== win.id || document.hidden) throw Error()
  monitoredTab = tab.id
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    active: tab.active,
    focused: win.focused,
    incognito: tab.incognito,
    url: tab.url,
    pending: !!tab.pendingUrl,
    status: tab.status ?? '',
    split: tab.splitViewId !== undefined && tab.splitViewId !== -1,
  }
}
function bytes(data: string) {
  const prefix = 'data:image/jpeg;base64,'
  if (!data.startsWith(prefix) || data.length > prefix.length + 4 * Math.ceil((10 * 1024 * 1024) / 3)) throw Error()
  return Uint8Array.from(atob(data.slice(prefix.length)), (c) => c.charCodeAt(0)).buffer
}
async function encode(raw: string, signal: AbortSignal) {
  const file = new File([bytes(raw)], 'screen.jpg', { type: 'image/jpeg' })
  const prepared = await preparePhoto(file, signal)
  return bytes(prepared)
}
capture.onclick = async () => {
  if (voice || !ready || attempt || !session || document.hidden) return
  received = false
  const client = session
  const target = bindScreen(() => inspect(target.signal))
  attempt = target
  capture.disabled = true
  status('表示中の範囲を撮影しています。')
  try {
    const shot = await target.prepare(
      (win) => chrome.tabs.captureVisibleTab(win, { format: 'jpeg', quality: 90 }),
      encode,
    )
    if (attempt !== target) return
    objectUrl = URL.createObjectURL(new Blob([shot.bytes], { type: 'image/jpeg' }))
    preview.src = objectUrl
    await preview.decode()
    if (attempt !== target) return
    status('送る画像を確認してください。')
    el('review').hidden = false
    send.disabled = false
    send.onclick = async () => {
      if (attempt !== target || send.disabled || !ready) return
      send.disabled = true
      try {
        const transfer = await shot.confirm()
        if (attempt !== target) return
        transmitting = true
        el('review').hidden = true
        send.onclick = null
        if (!client.send(transfer.bytes, transfer.allowed)) client.close()
      } catch {
        if (attempt === target) invalidate()
      }
    }
  } catch {
    if (attempt !== target) return
    discard()
    status('撮影できません。通常のHTTPSページで拡張アイコンを押し、読み込み完了後にお試しください。')
  }
}
const relevant = (id: number) => monitoredTab === undefined || monitoredTab === id
chrome.tabs.onActivated.addListener((info) => {
  if (monitoredWindow === undefined || monitoredWindow === info.windowId) invalidate()
})
chrome.tabs.onUpdated.addListener((id, change) => {
  if (
    relevant(id) &&
    (change.status || change.url !== undefined || change.splitViewId !== undefined || change.discarded)
  )
    invalidate()
})
chrome.tabs.onRemoved.addListener((id) => {
  if (relevant(id)) invalidate()
})
chrome.tabs.onReplaced.addListener((_, id) => {
  if (relevant(id)) invalidate()
})
chrome.tabs.onDetached.addListener((id) => {
  if (relevant(id)) invalidate()
})
chrome.tabs.onMoved.addListener((id) => {
  if (relevant(id)) invalidate()
})
chrome.windows.onFocusChanged.addListener((id) => {
  if (id !== monitoredWindow) invalidate()
})
function exit() {
  stopAudio()
  key.value = ''
  session?.close()
  discard()
}
window.addEventListener('pagehide', exit)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) exit()
})
