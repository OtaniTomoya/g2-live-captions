import { writeFile } from 'node:fs/promises'
import { build } from 'vite'
import { BROWSER_AUDIO, BROWSER_EMAIL, extensionSocketUrl } from '../src/providers.ts'

const url = extensionSocketUrl()
const root = 'browser-extension'
const input = url
  ? {
      index: root + '/index.html',
      worker: root + '/worker.ts',
      ...(BROWSER_AUDIO ? { 'tab-pcm': root + '/tab-pcm.ts' } : {}),
    }
  : { disabled: root + '/disabled.html' }
await build({
  configFile: false,
  root,
  publicDir: false,
  define: {
    __BROWSER_AUDIO__: JSON.stringify(BROWSER_AUDIO && !!url),
    __BROWSER_EMAIL__: JSON.stringify(BROWSER_EMAIL),
    __BROWSER_RELAY__: JSON.stringify(url ?? ''),
  },
  build: { emptyOutDir: true, rollupOptions: { input, output: { entryFileNames: '[name].js' } } },
})
const manifest = {
  manifest_version: 3,
  minimum_chrome_version: '123',
  name: url && BROWSER_AUDIO ? '画面・タブ音声をスマホに送る' : '画面をスマホに送る',
  version: '1.0.0',
  incognito: 'not_allowed',
  ...(url
    ? {
        permissions: ['activeTab', 'sidePanel', ...(BROWSER_AUDIO ? ['tabCapture'] : [])],
        side_panel: { default_path: 'index.html' },
        background: { service_worker: 'worker.js', type: 'module' },
        action: { default_title: 'このタブでブラウザー連携を開く' },
      }
    : { action: { default_popup: 'disabled.html' } }),
  content_security_policy: {
    extension_pages:
      "default-src 'self'; object-src 'none'; img-src 'self' blob:; base-uri 'none'; form-action 'none'; connect-src " +
      (url ? new URL(url).origin : "'none'"),
  },
}
await writeFile(root + '/dist/manifest.json', JSON.stringify(manifest, null, 2))
