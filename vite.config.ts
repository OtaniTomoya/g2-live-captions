import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { transliterate } from 'transliteration'
import { defineConfig, type Plugin } from 'vite'
import { widgetPackage } from './src/dashboard-package'
import { DASHBOARD_ORIGINS, dashboardSite } from './src/providers'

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
// Ship only the relevant scripts, without the full transliteration dictionary.
function romanization(): Plugin {
  const name = 'virtual:lens-romanization'
  return {
    name: 'lens-romanization',
    resolveId(id) {
      if (id === name) return '\0' + name
    },
    load(id) {
      if (id !== '\0' + name) return
      const map: Record<string, string> = {}
      for (let n = 0x590; n <= 0xe5b; n++) {
        const ch = String.fromCodePoint(n)
        if (/\p{sc=Inherited}/u.test(ch) && /\p{scx=Arabic}/u.test(ch) && /\p{M}/u.test(ch)) {
          map[ch] = ''
          continue
        }
        if (!/[\p{sc=Arabic}\p{sc=Hebrew}\p{sc=Devanagari}\p{sc=Bengali}\p{sc=Thai}]/u.test(ch)) continue
        const value = transliterate(ch)
        if (/^[a-z0-9'`~+%-]+$/i.test(value)) map[ch] = value
        else if (/\p{M}/u.test(ch)) map[ch] = ''
      }
      Object.assign(map, { ا: 'a', أ: 'a', إ: 'i', ء: "'", ة: 'h', ى: 'a', א: 'a', ৎ: 't', อ: 'o' })
      return 'export default ' + JSON.stringify(map)
    },
  }
}
export default defineConfig({
  base: './',
  resolve: {
    alias: [
      { find: /^onnxruntime-web\/webgpu$/, replacement: 'onnxruntime-web/wasm' },
      { find: /^onnxruntime-common$/, replacement: 'onnxruntime-web/wasm' },
    ],
  },
  plugins: [
    widgetPackage(dashboardSite(), DASHBOARD_ORIGINS.size),
    romanization(),
    fontIndex(),
    pdfParser(),
    {
      name: 'pdf-licenses',
      generateBundle() {
        for (const file of ['LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.md']) {
          this.emitFile({
            type: 'asset',
            fileName: 'resampler/' + file,
            source: readFileSync('node_modules/@pipedog/resampler-wasm/' + file),
          })
        }
        for (const file of ['silero', 'vad-web', 'onnxruntime']) {
          this.emitFile({
            type: 'asset',
            fileName: file + '-LICENSE.txt',
            source: readFileSync('docs/licenses/' + file + '.txt'),
          })
        }
        this.emitFile({
          type: 'asset',
          fileName: 'transformers-LICENSE.txt',
          source: readFileSync('node_modules/@huggingface/transformers/LICENSE'),
        })
        this.emitFile({
          type: 'asset',
          fileName: 'pdfjs-dist/CHANGES.txt',
          source:
            'Modified PDF.js worker for local text extraction. DecodeStream allocations are limited, Flate uses the incremental decoder, and Brotli streams are rejected.',
        })
        this.emitFile({
          type: 'asset',
          fileName: 'transliteration-LICENSE.txt',
          source: readFileSync('node_modules/transliteration/LICENSE.txt'),
        })
        this.emitFile({
          type: 'asset',
          fileName: 'qr-LICENSE.txt',
          source: readFileSync('node_modules/qr/LICENSE-MIT'),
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
  worker: { format: 'es', plugins: () => [romanization(), fontIndex(), pdfParser()] },
  build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
})
