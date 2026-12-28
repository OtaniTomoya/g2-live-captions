import { writeFile } from 'node:fs/promises'
import { build } from 'vite'
import { presenterSocketUrl } from '../src/providers.ts'

import { framePermissions } from './frames.ts'

const url = presenterSocketUrl()
const optional = framePermissions(process.env.PRESENTER_FRAME_ORIGIN, url)
const base = { configFile: false, root: 'extension', publicDir: false }
await build({
  ...base,
  build: {
    rollupOptions: {
      input: { index: 'extension/index.html', worker: 'extension/worker.ts' },
      output: { entryFileNames: '[name].js' },
    },
  },
})
await build({
  ...base,
  build: {
    emptyOutDir: false,
    lib: { entry: 'content.ts', formats: ['iife'], name: 'Presenter', fileName: () => 'content.js' },
  },
})
await writeFile(
  'extension/dist/manifest.json',
  JSON.stringify(
    {
      manifest_version: 3,
      ...optional,
      minimum_chrome_version: '121',
      version: '1.0.0',
      name: '発表リモコン',
      action: { default_title: 'この資料で発表する' },
      background: { service_worker: 'worker.js', type: 'module' },
      permissions: ['activeTab', 'scripting'],
      content_security_policy: {
        extension_pages: `default-src 'self'; object-src 'none'; connect-src ${url ? new URL(url).origin : "'none'"}`,
      },
    },
    null,
    2,
  ),
)
