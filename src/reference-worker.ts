import { type ReferenceInput, rankReferences } from './reference-rank'

self.onmessage = ({ data }: MessageEvent<ReferenceInput>) => self.postMessage(rankReferences(data))
