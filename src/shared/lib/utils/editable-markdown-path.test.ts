import { expect, it } from 'vitest'
import { editableMarkdownPath } from './editable-markdown-path'

it('accepts only regular Markdown files at canonical workspace-relative locations', () => {
  for (const path of ['notes.MD', 'folder/a.MarkDown', 'folder/AGENTS.md']) {
    expect(editableMarkdownPath(path, 'file')).toBe(true)
  }
  for (const path of [null, '/mounts/a.md', '../a.md', 'md', '.env', 'AGENTS.MD', 'claude.md', 'a/.CLAUDE/x.md']) {
    expect(editableMarkdownPath(path, 'file')).toBe(false)
  }
  expect(editableMarkdownPath('folder.md', 'directory')).toBe(false)
})
