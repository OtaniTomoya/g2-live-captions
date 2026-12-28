import type { SendEmail } from '@cloudflare/workers-types'
import { z } from 'zod'

export type Mail = { MAIL?: SendEmail; MAIL_TO?: string; MAIL_FROM?: string; SERVICE_ORIGIN: string }
export function configured(env: Mail): env is Required<Mail> {
  return !!env.MAIL && z.email().safeParse(env.MAIL_FROM).success && z.email().safeParse(env.MAIL_TO).success
}
export async function deliver(env: Mail, token: string) {
  if (!configured(env)) throw Error()
  await env.MAIL.send({
    from: env.MAIL_FROM,
    to: env.MAIL_TO,
    subject: 'ブラウザー接続の確認',
    text: [
      'ご自身でブラウザーとスマホの接続を開始した場合だけ、5分以内にPCで次のリンクを開いてください。スマホは受け取り画面のままにしてください。',
      env.SERVICE_ORIGIN + '/invite#' + token,
      '心当たりがない場合はリンクを開かず、このメールを削除してください。リンクを他の人に渡さないでください。',
    ].join('\n\n'),
  })
}

const script = `
let token = location.hash.slice(1)
history.replaceState(null, '', '/invite')
const button = document.getElementById('confirm')
const status = document.getElementById('status')
if (/^[a-f0-9]{64}$/.test(token)) {
  button.disabled = false
  status.textContent = 'PCとスマホで接続を始めた方だけ、確認に進んでください。'
  button.onclick = async () => {
    if (button.disabled) return
    button.disabled = true
    const body = token
    token = ''
    status.textContent = '確認しています。'
    try {
      const response = await fetch('/invite', {
        method:'POST', headers:{'Content-Type':'application/octet-stream'}, body,
        credentials:'omit', redirect:'error', cache:'no-store', referrerPolicy:'no-referrer',
        signal:AbortSignal.timeout(10000)
      })
      if (response.status === 204) {
        status.textContent = 'PCの拡張とスマホに戻り、照合番号の全32桁を確認してください。'
        return
      }
    } catch {}
    status.textContent = '結果を確認できません。両方の画面を確認し、接続が終了していたら最初からやり直してください。'
  }
}
window.addEventListener('pagehide', () => {
  token = ''
  button.disabled = true
  status.textContent = 'このページは閉じてください。'
})
`
export function landing() {
  const nonce = crypto.randomUUID()
  return new Response(
    `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ブラウザー接続の確認</title><style nonce="${nonce}">
:root{color-scheme:light dark;font:1rem/1.65 system-ui,sans-serif}
main{max-width:30rem;margin:10vh auto;padding:1.25rem}
h1{font-size:1.4rem}button{padding:.75rem 1rem;font:inherit;border-radius:.65rem;border:0;background:#06685a;color:white}
button:disabled{opacity:.55}
</style></head>
<body><main><h1>ブラウザー接続の確認</h1>
<p>スマホは受け取り画面を開いたままにしてください。この操作だけでは画像は送信されません。</p>
<p id="status" role="status">リンクを確認できません。メールのリンクを開き直してください。</p>
<button id="confirm" disabled>このブラウザーの接続確認に進む</button></main>
<script nonce="${nonce}">${script}</script></body></html>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      },
    },
  )
}
