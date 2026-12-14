import type { Direction } from './units'

/** Translation prompts (SPEC §16.1). Own wording. */

const TARGET: Readonly<Record<Direction, { readonly source: string; readonly target: string }>> = {
  'ja-en': { source: 'Japanese', target: 'English' },
  'x-ja': { source: 'the speaker’s language (any language except Japanese)', target: 'Japanese' },
}

export const CONTEXT_UNITS = 3

export function translationSystem(direction: Direction): string {
  const t = TARGET[direction]
  const style =
    direction === 'ja-en'
      ? 'The user will read your English aloud in a conversation: use clear, natural spoken English with short sentences.'
      : 'Write natural, concise Japanese (です/ます or plain style matching the speaker), easy to read at a glance on smart glasses.'
  return [
    'You are a live interpreter at an academic conference.',
    `Translate the text after "Translate:" from ${t.source} into ${t.target}.`,
    'Be faithful: do not add, drop or soften content. Keep names, numbers, units, technical terms and acronyms (keep well-known English terms as they are).',
    'The text comes from speech recognition and may contain recognition errors or be a sentence fragment: use the context to infer the intended words, and translate a fragment as a fragment.',
    style,
    'Output only the translation: no quotes, notes, explanations, romanization or the original text.',
  ].join('\n')
}

/** `context` = sources of the previous units (oldest first); only the last CONTEXT_UNITS are sent. */
export function translationUser(text: string, context: readonly string[]): string {
  const ctx = context.slice(-CONTEXT_UNITS).filter((c) => c.trim() !== '')
  const head =
    ctx.length > 0 ? `Context (earlier speech, do not translate):\n${ctx.map((c) => `- ${c}`).join('\n')}\n\n` : ''
  return `${head}Translate:\n${text}`
}
