import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { defineConfig, type Plugin } from 'vite'

// Fontsource's declared Unicode ranges include unassigned glyphs. Index actual glyphs at build time.
function fontIndex(): Plugin {
  return {
    name: 'jp-coverage',
    resolveId(id) {
      if (id === 'virtual:jp-fonts') return '\0' + id
    },
    load(id) {
      if (id !== '\0virtual:jp-fonts') return
      const kit = createRequire(import.meta.url)('fontkit')
      const seen = new Set<number>()
      const sets = []
      for (const key of [
        'japanese',
        'latin',
        'latin-ext',
        'vietnamese',
        'cyrillic',
        ...Array.from({ length: 120 }, (_, i) => i),
      ]) {
        const path = '/node_modules/@fontsource/noto-sans-jp/files/noto-sans-jp-' + key + '-400-normal.woff'
        const font = kit.openSync(process.cwd() + path)
        const points = font.characterSet.filter((n: number) => !seen.has(n) && font.hasGlyphForCodePoint(n))
        if (!points.length) continue
        for (const n of points) seen.add(n)
        sets.push(
          `[${JSON.stringify(String.fromCodePoint(...points))},()=>import('${path}?inline').then(m=>m.default)]`,
        )
      }
      return 'export default [' + sets.join(',') + ']'
    },
  }
}
export default defineConfig({
  base: './',
  plugins: [
    fontIndex(),
    {
      name: 'pdf-licenses',
      generateBundle() {
        for (const file of ['LICENSE', 'cmaps/LICENSE']) {
          this.emitFile({
            type: 'asset',
            fileName: 'pdfjs-dist/' + file + '.txt',
            source: readFileSync(createRequire(import.meta.url).resolve('pdfjs-dist/' + file)),
          })
        }
      },
    },
  ],
  worker: { format: 'es', plugins: () => [fontIndex()] },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
})
