import { render } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Draft, join, type Participant, type Question, questions, Rejected, readTicket, vote } from './guest-api'

const count = (s: string) => Array.from(s).length
function Guest() {
  const [ticket, setTicket] = useState(readTicket)
  const [code, setCode] = useState(ticket?.code ?? '')
  const [room, setRoom] = useState<Participant>()
  const [rows, setRows] = useState<Question[]>()
  const [text, setText] = useState('')
  const [name, setName] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const draft = useRef(new Draft())
  const active = useRef<AbortController | null>(null)
  const reading = useRef<AbortController | null>(null)
  const [stale, setStale] = useState(false)
  function leave(message: string) {
    reading.current?.abort()
    setStale(false)
    active.current?.abort()
    active.current = null
    draft.current.edit()
    setRoom(undefined)
    setRows(undefined)
    setText('')
    setName('')
    setTicket(undefined)
    setCode('')
    setBusy(false)
    setNotice(message)
  }
  useLayoutEffect(() => () => active.current?.abort(), [])
  useLayoutEffect(() => {
    if (!room) return
    async function refresh() {
      if (document.hidden || active.current || reading.current || !room) return
      const job = new AbortController()
      reading.current = job
      try {
        const latest = await questions(room, job.signal)
        if (!job.signal.aborted) {
          setRows(latest)
          setStale(false)
        }
      } catch (error) {
        if (job.signal.aborted) return
        if (error instanceof Rejected && (error.status === 403 || error.status === 410))
          leave('質問の受付が終了しました。')
        else setStale(true)
      } finally {
        if (reading.current === job) reading.current = null
      }
    }
    const visibility = () => {
      if (document.hidden) reading.current?.abort()
      else void refresh()
    }
    document.addEventListener('visibilitychange', visibility)
    const timer = setInterval(refresh, 15000)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      clearInterval(timer)
      reading.current?.abort()
      reading.current = null
    }
  }, [room])
  async function run(action: 'join' | 'ask' | 'vote' | 'list', id = '') {
    if (active.current) return
    reading.current?.abort()
    const job = new AbortController()
    const signal = job.signal
    active.current = job
    setBusy(true)
    setNotice('')
    let success = ''
    let participant = room
    try {
      if (action === 'join') {
        if (ticket === null) return
        participant = await join(ticket?.code ?? code, ticket?.session, signal)
        if (signal.aborted) return
        setRoom(participant)
      }
      if (!participant) return
      if (action === 'ask') {
        await draft.current.send(participant, text, name, signal)
        if (signal.aborted) return
        success = '質問を送りました。'
        setText('')
      }
      if (action === 'vote') {
        await vote(participant, id, signal)
        if (signal.aborted) return
        success = '投票しました。'
        setRows((old) => old?.map((q) => (q.id === id ? { ...q, voted: true, votes: q.votes + 1 } : q)))
      }
      const result = await questions(participant, signal)
      if (!signal.aborted) {
        setStale(false)
        setRows(result)
        setNotice(success)
      }
    } catch (error) {
      if (signal.aborted) return
      const status = error instanceof Rejected ? error.status : 0
      if (status === 410 || (status === 403 && participant)) leave('質問の受付が終了したか、参加期限が切れました。')
      else if (status === 429) setNotice(success + '混み合っています。しばらくしてからお試しください。')
      else if (success) setNotice(success + '一覧を更新できませんでした。')
      else if (status === 403) setNotice('参加コードかQRコードを確認してください。')
      else if (status === 409)
        setNotice(action === 'vote' ? '回答済みです。一覧を更新してください。' : '受付の上限に達しました。')
      else if (status === 400) setNotice('文字数、改行、リンクや鍵に似た文字列がないか確認してください。')
      else
        setNotice(
          action === 'ask'
            ? '送信を確認できませんでした。内容を変えずに再送できます。'
            : '通信できませんでした。もう一度お試しください。',
        )
    } finally {
      if (active.current === job) {
        active.current = null
        setBusy(false)
      }
    }
  }
  const status = <p role="status">{busy ? '通信中…' : notice}</p>
  if (!room)
    return (
      <main>
        <header>発表の質問受付</header>
        <h1>質問に参加する</h1>
        <p>質問と名前、票数は参加コードを知っている人に公開されます。個人情報や秘密の情報は書かないでください。</p>
        <p>受付は最長12時間で終了し、終了から12時間後にデータを削除します。</p>
        {ticket === null ? (
          <p>QRコードを読み取れません。発表者に確認してください。</p>
        ) : (
          <form
            autoComplete="off"
            onSubmit={(e) => {
              e.preventDefault()
              void run('join')
            }}
          >
            <label>
              参加コード
              <input
                data-action="code"
                value={code}
                readOnly={!!ticket || busy}
                required
                pattern="[A-HJ-NP-Za-hj-np-z2-9]{6}"
                maxLength={6}
                placeholder="6文字の英数字"
                onInput={(e) => setCode(e.currentTarget.value)}
              />
            </label>
            <button type="submit" data-action="join" disabled={busy || !/^[A-HJ-NP-Z2-9]{6}$/i.test(code)}>
              参加する
            </button>
          </form>
        )}
        {status}
        {ticket !== undefined && (
          <button type="button" onClick={() => leave('')}>
            コードを手入力する
          </button>
        )}
      </main>
    )
  return (
    <main>
      <header>
        発表の質問受付
        <button type="button" data-action="leave" onClick={() => leave('退出しました。')}>
          退出
        </button>
      </header>
      <h1>質問を送る</h1>
      <form
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault()
          void run('ask')
        }}
      >
        <label>
          質問（1人5件まで）
          <textarea
            data-action="text"
            rows={3}
            required
            readOnly={busy}
            value={text}
            onInput={(e) => {
              draft.current.edit()
              setText(e.currentTarget.value)
            }}
          />
        </label>
        <small>残り{240 - count(text)}文字</small>
        <label>
          名前（任意・32文字まで）
          <input
            data-action="name"
            readOnly={busy}
            value={name}
            onInput={(e) => {
              draft.current.edit()
              setName(e.currentTarget.value)
            }}
          />
        </label>
        <button
          type="submit"
          data-action="ask"
          disabled={busy || !text.trim() || count(text) > 240 || count(name) > 32 || /[\r\n]/.test(text)}
        >
          質問を送る
        </button>
        {/[\r\n]/.test(text) && <p>改行を削除してください。</p>}
        {count(name) > 32 && <p>名前を32文字以内にしてください。</p>}
      </form>
      {status}
      <header>
        <h2>みんなの質問</h2>
        <button data-action="refresh" type="button" disabled={busy} onClick={() => void run('list')}>
          更新
        </button>
      </header>
      {stale && <p>一覧を自動更新できませんでした。更新ボタンで再試行してください。</p>}
      {rows?.length === 0 && <p>受付中の質問はありません。</p>}
      {rows?.map((q) => (
        <article key={q.id}>
          <small>{q.name || '匿名'}</small>
          <p>{q.text}</p>
          <button type="button" data-action="vote" disabled={busy || q.voted} onClick={() => void run('vote', q.id)}>
            {q.votes}票　{q.voted ? '投票済み' : '投票する'}
          </button>
        </article>
      ))}
    </main>
  )
}
export function mountGuest(root: HTMLElement) {
  const clear = () => render(null, root)
  const change = () => {
    if (!location.href.includes('#')) return
    clear()
    render(<Guest />, root)
  }
  const restore = (event: PageTransitionEvent) => {
    if (event.persisted) render(<Guest />, root)
  }
  window.addEventListener('hashchange', change)
  window.addEventListener('pagehide', clear)
  window.addEventListener('pageshow', restore)
  render(<Guest />, root)
  return () => {
    window.removeEventListener('hashchange', change)
    window.removeEventListener('pagehide', clear)
    window.removeEventListener('pageshow', restore)
    clear()
  }
}
