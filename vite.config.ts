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
// PDF.js has no output limit for compressed content streams. Keep the pinned decoder,
// but use its incremental Flate path and bound DecodeStream allocations before growth.
function pdfParser(): Plugin {
  const id = 'virtual:pdf-parser'
  return {
    name: 'pdf-parser',
    resolveId(name) {
      if (name === id) return '\0' + id
    },
    load(name) {
      if (name !== '\0' + id) return
      let code = readFileSync(createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.worker.mjs'), 'utf8')
      function patch(before: string, after: string) {
        if (code.split(before).length !== 2) throw new Error('Review PDF.js decoder changes before building')
        code = code.replace(before, after)
      }
      patch(
        'class DecodeStream extends BaseStream {',
        `
        let remainingDecodeBytes = 32 * 1024 * 1024
        function rejectDecode() {
          globalThis.postMessage?.('pdf-decode-limit')
          throw new Error('PDF decode limit')
        }
        class DecodeStream extends BaseStream {`,
      )
      patch(
        'const buffer2 = new Uint8Array(size);',
        `
        if(size > 8 * 1024 * 1024 || size > remainingDecodeBytes)rejectDecode()
        remainingDecodeBytes -= size
        const buffer2 = new Uint8Array(size);`,
      )
      patch('  #isAsync = true;\n  #decodeInJS = false;', '  #isAsync = false;\n  #decodeInJS = true;')
      patch('return new BrotliStream(stream, maybeLength);', 'return rejectDecode();')
      return code.split('//# sourceMappingURL=pdf.worker.mjs.map')[0]
    },
  }
}
export default defineConfig({
  base: './',
  plugins: [
    fontIndex(),
    pdfParser(),
    {
      name: 'pdf-licenses',
      generateBundle() {
        this.emitFile({
          type: 'asset',
          fileName: 'pdfjs-dist/CHANGES.txt',
          source:
            'Modified PDF.js worker for local text extraction. DecodeStream allocations are limited, Flate uses the incremental decoder, and Brotli streams are rejected.',
        })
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
  worker: { format: 'es', plugins: () => [fontIndex(), pdfParser()] },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
})
