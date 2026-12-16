import { stripMarkdownPreview } from '@shared/lib/markdown-preview'

// Only for derived titles. A title entered by a person is already plain text.
export function threadTitle(text: string) {
  return stripMarkdownPreview(text).slice(0, 120).trim() || 'Thread'
}
