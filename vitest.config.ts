import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { configDefaults, defineConfig } from 'vitest/config'
import app from './vite.config'

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({ wrangler: { configPath: './worker/onedrive/wrangler.jsonc' }, remoteBindings: false }),
        ],
        test: { name: 'onedrive-worker', include: ['test/worker/onedrive-*.test.ts'] },
      },

      { ...app, test: { name: 'phone', exclude: [...configDefaults.exclude, 'test/worker/**'] } },
      {
        plugins: [cloudflareTest({ wrangler: { configPath: './worker/tasks/wrangler.jsonc' }, remoteBindings: false })],
        test: { name: 'tasks-worker', include: ['test/worker/tasks-*.test.ts'] },
      },
      {
        plugins: [cloudflareTest({ wrangler: { configPath: './worker/drive/wrangler.jsonc' }, remoteBindings: false })],
        test: { name: 'drive-worker', include: ['test/worker/drive-*.test.ts'] },
      },
      {
        plugins: [cloudflareTest({ wrangler: { configPath: './worker/wrangler.jsonc' }, remoteBindings: false })],
        test: {
          name: 'calendar-worker',
          include: ['test/worker/**/*.test.ts'],
          exclude: [
            'test/worker/tasks-*.test.ts',
            'test/worker/drive-*.test.ts',
            'test/worker/onedrive-*.test.ts',
            'test/worker/reminder-*.test.ts',
            'test/worker/digest-*.test.ts',
            'test/worker/audience-*.test.ts',
            'test/worker/backup-*.test.ts',
            'test/worker/archive-*.test.ts',
            'test/worker/shortcut-*.test.ts',
            'test/worker/script-*.test.ts',
            'test/worker/slides-*.test.ts',
            'test/worker/browser-*.test.ts',
          ],
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './worker/digest/wrangler.jsonc' },
            remoteBindings: false,
            miniflare: {
              bindings: {
                MAIL_FROM: 'sender@example.invalid',
                MAIL_TO: 'owner@example.invalid',
                APP_ORIGIN: 'https://app.invalid',
                SERVICE_ORIGIN: 'https://digest.invalid',
                ZONE: 'Asia/Tokyo',
                MAIL_KEY: 'g2dg_' + 'a'.repeat(43),
              },
            },
          }),
        ],
        test: { name: 'digest-worker', include: ['test/worker/digest-*.test.ts'] },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './worker/reminder/wrangler.jsonc' },
            remoteBindings: false,
            miniflare: {
              bindings: {
                MAIL_FROM: 'sender@example.invalid',
                MAIL_TO: 'owner@example.invalid',
                APP_ORIGIN: 'https://app.invalid',
                SERVICE_ORIGIN: 'https://notice.invalid',
                MAIL_KEY: 'g2rm_' + 'a'.repeat(43),
              },
            },
          }),
        ],
        test: { name: 'reminder-worker', include: ['test/worker/reminder-*.test.ts'] },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './worker/audience/wrangler.jsonc' },
            remoteBindings: false,
            miniflare: {
              bindings: {
                APP_ORIGIN: 'https://app.invalid',
                SERVICE_ORIGIN: 'https://questions.invalid',
                QUESTION_KEY: 'g2qa_' + 'a'.repeat(43),
              },
            },
          }),
        ],
        test: { name: 'audience-worker', include: ['test/worker/audience-*.test.ts'] },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './worker/backup/wrangler.jsonc' },
            remoteBindings: false,
            miniflare: {
              bindings: {
                APP_ORIGIN: 'https://app.invalid',
                SERVICE_ORIGIN: 'https://backup.invalid',
                BACKUP_KEY: 'g2bc_' + 'abcdefgh'.repeat(5) + 'abA',
              },
            },
          }),
        ],
        test: { name: 'backup-worker', include: ['test/worker/backup-*.test.ts'] },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './worker/archive/wrangler.jsonc' },
            remoteBindings: false,
            miniflare: {
              bindings: {
                APP_ORIGIN: 'https://app.invalid',
                SERVICE_ORIGIN: 'https://audio.invalid',
                ARCHIVE_KEY: 'g2ac_' + 'abcdefgh'.repeat(5) + 'abA',
              },
            },
          }),
        ],
        test: { name: 'archive-worker', include: ['test/worker/archive-*.test.ts'] },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './worker/shortcut/wrangler.jsonc' },
            remoteBindings: false,
            miniflare: {
              bindings: {
                APP_ORIGIN: 'https://app.invalid',
                SERVICE_ORIGIN: 'https://photo.invalid',
                PHOTO_KEY: 'g2pw_' + 'abcdefgh'.repeat(5) + 'abA',
              },
            },
          }),
        ],
        test: { name: 'shortcut-worker', include: ['test/worker/shortcut-*.test.ts'] },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './worker/script/wrangler.jsonc' },
            remoteBindings: false,
            miniflare: {
              bindings: {
                APP_ORIGIN: 'https://app.invalid',
                SERVICE_ORIGIN: 'https://script.invalid',
                SCRIPT_KEY: 'g2sc_' + 'a'.repeat(43),
              },
            },
          }),
        ],
        test: { name: 'script-worker', include: ['test/worker/script-*.test.ts'] },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './worker/slides/wrangler.jsonc' },
            remoteBindings: false,
            miniflare: {
              bindings: {
                APP_ORIGIN: 'https://app.invalid',
                SERVICE_ORIGIN: 'https://slides.invalid',
                EXTENSION_ORIGIN: 'chrome-extension://' + 'a'.repeat(32),
                SLIDE_KEY: 'g2sl_' + 'a'.repeat(43),
              },
            },
          }),
        ],
        test: { name: 'slides-worker', include: ['test/worker/slides-*.test.ts'] },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './worker/browser/wrangler.jsonc' },
            remoteBindings: false,
            miniflare: {
              bindings: {
                APP_ORIGIN: 'https://app.invalid',
                SERVICE_ORIGIN: 'https://browser.invalid',
                EXTENSION_ORIGIN: 'chrome-extension://' + 'a'.repeat(32),
                MAIL_FROM: 'sender@example.invalid',
                MAIL_TO: 'owner@example.invalid',
                BROWSER_KEY: 'g2br_' + 'abcdefgh'.repeat(5) + 'abA',
              },
            },
          }),
        ],
        test: { name: 'browser-worker', include: ['test/worker/browser-*.test.ts'] },
      },
    ],
  },
})
