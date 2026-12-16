import { extractMemory } from './memory-extract'

self.onmessage = ({ data }: MessageEvent<{ source: string; format: 'csv' | 'md' }>) => {
  try {
    self.postMessage(extractMemory(data.source, data.format))
  } catch (error) {
    const code = error instanceof Error ? error.message : ''
    self.postMessage(['text', 'limit', 'csv', 'header', 'kind', 'markdown', 'empty'].includes(code) ? code : 'format')
  }
}
