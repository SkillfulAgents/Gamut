import { expect, it } from 'vitest'
import { editableMarkdownPath } from './editable-markdown-path'

it('accepts only regular Markdown files at canonical workspace-relative locations', () => {
  for (const path of ['notes.MD', 'folder/a.MarkDown', 'folder/AGENTS.md']) {
    expect(editableMarkdownPath(path)).toBe(true)
  }
  for (const path of ['/mounts/a.md', '../a.md', 'md', '.env', 'AGENTS.MD', 'claude.md', 'a/.CLAUDE/x.md']) {
    expect(editableMarkdownPath(path)).toBe(false)
  }
})
