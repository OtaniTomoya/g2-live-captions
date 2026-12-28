import { pptxNotes } from '../src/pptx-notes'
import { type PresenterStatus, presentSlides } from '../src/presenter-session'
import { presenterSocketUrl } from '../src/providers'
import { presenterKey, slideNotes } from '../src/slide-protocol'
import { embedded } from './embedded'
import { frameHost } from './frames'
import { CleanupFailure } from './permission'
import { channel, type Request, source } from './source'

const el = (id: string) => document.getElementById(id) as HTMLElement
const input = (id: string) => el(id) as HTMLInputElement
const go = el('go') as HTMLButtonElement
const title = el('title'),
  status = el('status'),
  key = input('key'),
  file = input('file'),
  setup = el('setup'),
  preview = el('preview')
const life = new AbortController()
let session: ReturnType<typeof presentSlides> | undefined, port: chrome.runtime.Port | undefined
function finish(message: string) {
  if (life.signal.aborted) return
  life.abort()
  session?.close()
  port?.disconnect()
  port = session = undefined
  title.textContent = '接続を終了しました'
  status.textContent = message
  el('embedded').onclick = null
  el('embedded').hidden = true
  go.onclick = el('save').onclick = el('capture').onclick = null
  preview.textContent = key.value = file.value = ''
  for (const id of ['capture', 'save', 'setup', 'go', 'preview', 'secret', 'stop']) el(id).hidden = true
}
const failed = () =>
  finish('資料または通信を確認できません。移動結果を画面で確認し、発表画面の拡張アイコンから再開してください。')
function step(label: string, run: () => Promise<void>) {
  life.signal.throwIfAborted()
  go.textContent = label
  go.hidden = go.disabled = false
  go.onclick = () => {
    go.disabled = true
    run().catch(failed)
  }
}
function update(state: PresenterStatus) {
  if (state.kind === 'ended')
    return state.uncertain
      ? failed()
      : finish('発表画面と通信状態を確認してください。再接続には拡張アイコンを押します。')
  go.hidden = true
  title.textContent = 'スマホと接続'
  if (state.kind === 'offer') status.textContent = 'スマホに入力する番号（60秒以内）\n' + state.code
  if (state.kind === 'verify') {
    status.textContent = 'スマホの確認番号と一致しますか？\n' + state.compare
    step('一致したので接続', async () => session?.approve(state.compare))
  }
  if (state.kind === 'waiting') status.textContent = '接続を確認しています。'
  if (state.kind === 'live') {
    title.textContent = '発表中'
    status.textContent = state.page + ' / ' + state.total + ' ページ\nこのウィンドウを開いたまま発表してください。'
  }
}
async function start() {
  const configured = presenterSocketUrl()
  const [tab, documentId, name] = location.hash.slice(1).split('/')
  history.replaceState(null, '', location.pathname)
  if (!configured) return finish('専用の中継先を設定した拡張を使用してください。')
  const url = configured
  if (!tab || !documentId || !name)
    return finish('Google スライド、Canva、PowerPoint の対応する発表画面で拡張アイコンを押してください。')
  port = chrome.tabs.connect(Number(tab), { documentId, name })
  port.onDisconnect.addListener(failed)
  let request: Request = channel(port)
  const host = frameHost()
  if (host && (await request<string>({ kind: 'parent' }, life.signal)) === 'PowerPoint') {
    const button = el('embedded')
    button.hidden = false
    button.onclick = () => {
      button.hidden = go.hidden = setup.hidden = true
      status.textContent = '埋め込み画面の接続を準備しています。'
      void embedded({
        tabId: Number(tab),
        root: documentId,
        host,
        parent: request,
        life: life.signal,
        failed,
        prompt(accept) {
          status.textContent =
            'この発表中、ブラウザーの閲覧履歴を読み取れる権限と ' +
            host +
            ' へのアクセスを求めます。選んだタブの資料と埋め込み画面を確認するために使い、終了時に解除します。画面からのノート登録は使えません。'
          step('許可して埋め込み画面を使う', async () => {
            go.hidden = true
            accept()
          })
        },
        ready(child) {
          request = child
          const screen = document.querySelector<HTMLInputElement>('input[value=screen]')!
          if (screen.checked) document.querySelector<HTMLInputElement>('input[value=none]')!.checked = true
          screen.disabled = true
          setup.hidden = false
          status.textContent = '埋め込み画面にページ番号と前後のボタンを表示してください。'
          step('設定を開始', begin)
        },
      }).catch((error) => {
        if (!life.signal.aborted) failed()
        if (error instanceof CleanupFailure)
          status.textContent += ' 権限の解除を確認できません。拡張機能の設定を確認してください。'
      })
    }
  }
  const ask = <T>(message: object) => request<T>(message, life.signal)
  const mode = () => document.querySelector<HTMLInputElement>('input[name=mode]:checked')?.value
  setup.onchange = () => {
    file.hidden = mode() !== 'file'
  }
  setup.hidden = el('stop').hidden = false
  status.textContent = '発表画面にページ番号と前後のボタンを表示してください。'
  step('設定を開始', begin)
  async function begin(): Promise<void> {
    el('embedded').hidden = true
    const total = input('total')
    if (!total.reportValidity() || (mode() === 'file' && !file.files?.[0])) {
      status.textContent = '総ページ数とファイルの選択を確認してください。'
      return step('設定を開始', begin)
    }
    setup.hidden = true
    const pages = mode() === 'file' && file.files?.[0] ? await pptxNotes(file.files[0]) : undefined
    const site = await ask<string>({ kind: 'setup', total: total.value ? total.valueAsNumber : pages?.length })
    const picks = [
      ['counter', 'ページ番号'],
      ['previous', '前へボタン'],
      ['next', '次へボタン'],
    ]
    if (mode() === 'screen') picks.push(['notes', '発表者ノートだけを含む領域'])
    for (const [field, label] of picks) {
      title.textContent = site + '　' + label
      status.textContent =
        '20秒以内に発表画面の「' +
        label +
        '」にカーソルを合わせ、クリックせずに Alt＋S（Mac は option＋S）を押してください。'
      go.hidden = true
      if (!(await ask<boolean>({ kind: 'pick', field })))
        return finish('選択を確認できませんでした。ボタンの向きや表示を確認して再開してください。')
    }
    const initial = await ask<{ page: number; total: number }>({ kind: 'read' })
    if (mode() === 'screen') {
      const registered = Array<string>(initial.total).fill('')
      const capture = el('capture') as HTMLButtonElement,
        save = el('save') as HTMLButtonElement
      title.textContent = 'ノートを登録'
      status.textContent = '発表画面を手動で送り、必要なページを読み取って登録します。未登録のページは空欄です。'
      capture.hidden = false
      capture.onclick = () => {
        capture.disabled = go.disabled = true
        save.hidden = true
        preview.hidden = true
        ask<{ page: number; total: number; notes: string }>({ kind: 'preview' })
          .then((item) => {
            life.signal.throwIfAborted()
            if (item.total !== initial.total) throw Error()
            capture.disabled = go.disabled = false
            if (!slideNotes.safeParse(item.notes).success) {
              status.textContent = 'リンクや送信できない文字を除いてください。'
              return
            }
            status.textContent = '番号とノートが一致することを確認してください。再登録すると上書きされます。'
            preview.hidden = save.hidden = false
            preview.textContent = item.page + ' / ' + item.total + ' ページ\n' + (item.notes || '空欄')
            save.onclick = () => {
              registered[item.page - 1] = item.notes
              save.hidden = preview.hidden = true
              status.textContent = item.page + ' ページ目を登録しました。別のページも登録できます。'
            }
          })
          .catch(failed)
      }
      step('登録を終えて確認へ', async () => {
        capture.hidden = save.hidden = true
        capture.onclick = save.onclick = null
        await review(registered)
      })
      return
    }
    await review(pages)
    async function review(fixed?: string[]) {
      const slides = source(request, initial.total, fixed)
      const sample = await slides.read(life.signal)
      title.textContent = '送信内容の確認'
      status.textContent = site + '　' + sample.page + ' / ' + sample.total + ' ページ'
      preview.textContent = sample.notes || 'このページのノートはありません'
      preview.hidden = el('secret').hidden = false
      el('destination').textContent =
        new URL(url).hostname +
        ' に発表用の鍵、ページ番号、総数' +
        (pages ? 'と選択したファイルの各ページのノート' : mode() === 'screen' ? 'と登録済みの各ページのノート' : '') +
        'を送信します。資料の自動照合はできません。'
      step('接続番号を発行', async function pair() {
        if (!input('consent').checked || !presenterKey.safeParse(key.value).success) {
          status.textContent = '発表用の鍵と同意欄を確認してください。'
          return step('接続番号を発行', pair)
        }
        const check = await slides.read(life.signal)
        if (check.page !== sample.page || check.notes !== sample.notes || !slideNotes.safeParse(check.notes).success)
          return finish('資料が変わったか、ノートに送信できない文字やリンクがあります。')
        life.signal.throwIfAborted()
        const secret = key.value
        key.value = preview.textContent = ''
        preview.hidden = el('secret').hidden = go.hidden = true
        go.onclick = null
        update({ kind: 'waiting' })
        session = presentSlides(new WebSocket(url), secret, () => !life.signal.aborted, slides, update)
      })
    }
  }
}
el('stop').onclick = () => finish('発表を停止しました。操作中だった場合は資料の位置を確認してください。')
addEventListener('pagehide', failed)
start().catch(failed)
