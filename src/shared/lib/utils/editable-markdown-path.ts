export const MARKDOWN_EXTENSIONS = ['md', 'markdown']

export function editableMarkdownPath(resolved: string | null, kind: string | undefined): boolean {
  if (!resolved || kind !== 'file') return false
  const path = resolved.toLowerCase()
  const parts = path.split('/')
  const name = parts.at(-1)!
  return !parts.some(part => ['', '.', '..', '.claude'].includes(part))
    && path !== 'agents.md' && path !== 'claude.md'
    && name.lastIndexOf('.') > 0 && MARKDOWN_EXTENSIONS.includes(name.slice(name.lastIndexOf('.') + 1))
}
