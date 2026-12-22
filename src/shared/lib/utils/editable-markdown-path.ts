export const MARKDOWN_EXTENSIONS = ['md', 'markdown']

export function editableMarkdownPath(path: string): boolean {
  const lower = path.toLowerCase()
  const parts = lower.split('/')
  const name = parts.at(-1)!
  return !parts.some(part => ['', '.', '..', '.claude'].includes(part))
    && lower !== 'agents.md' && lower !== 'claude.md'
    && name.lastIndexOf('.') > 0 && MARKDOWN_EXTENSIONS.includes(name.slice(name.lastIndexOf('.') + 1))
}
