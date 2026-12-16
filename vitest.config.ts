import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { configDefaults, defineConfig } from 'vitest/config'
import app from './vite.config'

export default defineConfig({
  test: {
    projects: [
      { ...app, test: { name: 'phone', exclude: [...configDefaults.exclude, 'test/worker/**'] } },
      {
        plugins: [cloudflareTest({ wrangler: { configPath: './worker/wrangler.jsonc' }, remoteBindings: false })],
        test: { name: 'calendar-worker', include: ['test/worker/**/*.test.ts'] },
      },
    ],
  },
})
