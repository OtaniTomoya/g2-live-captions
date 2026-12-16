import { type ComponentChildren, h } from 'preact'
import { useMemo } from 'preact/hooks'
import { answerParts, type Part } from '../answer-markdown'
import type { Settings } from '../config'

function renderPart(part: Part): ComponentChildren {
  if (typeof part === 'string') return part
  return h(part.tag, part.tag === 'ol' ? { start: part.start } : null, ...part.children.map(renderPart))
}
export function AnswerMarkdown({ text, settings }: { text: string; settings: Settings }) {
  const parts = useMemo(() => answerParts(text, settings), [text, settings])
  if (!text.trim()) return null
  return (
    <div class="answer-markdown">{parts ? parts.map(renderPart) : 'キーを含む可能性があるため表示できません。'}</div>
  )
}
