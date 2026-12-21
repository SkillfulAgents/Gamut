import { describe, expect, it } from 'vitest'
import { appendAttachedFiles } from './attached-files'
import { appendDashboardCommentContext } from './dashboard-comment'
import { appendDictationNote } from './dictation-note'
import { appendSkillSuggestionNote } from './skill-suggestion-note'
import { parseUserMessageParts } from './user-message-parts'

describe('parseUserMessageParts', () => {
  it('lifts a sender prefix', () => {
    expect(parseUserMessageParts('\\[Dana]: hello')).toEqual({
      sender: 'Dana',
      mentions: [],
      silent: false,
      attachedFiles: [],
      mountedFolders: [],
      dashboardContext: null,
      text: 'hello',
    })
  })

  it('lifts attached files out of the text', () => {
    expect(parseUserMessageParts(
      'Hello\n\n[Attached files:]\n- /workspace/uploads/file.md',
    )).toEqual({
      sender: null,
      mentions: [],
      silent: false,
      attachedFiles: ['/workspace/uploads/file.md'],
      mountedFolders: [],
      dashboardContext: null,
      text: 'Hello',
    })
  })

  it('lifts mounted folders out of the text', () => {
    expect(parseUserMessageParts(
      'Hello\n\n[Mounted folders (read-write):]\n- /mounts/project (from /Users/joe/project)',
    )).toEqual({
      sender: null,
      mentions: [],
      silent: false,
      attachedFiles: [],
      mountedFolders: [{ containerPath: '/mounts/project', hostPath: '/Users/joe/project' }],
      dashboardContext: null,
      text: 'Hello',
    })
  })

  it('lifts the host\'s skill suggestion off the end, with the blocks before it', () => {
    const skill = { name: 'depot-intake', description: 'Prepare incoming supplier rows.', skillsetId: 'community', path: 'skills/depot-intake/SKILL.md' }
    const sent = appendSkillSuggestionNote(appendDictationNote('\\[Dana]: File the rows\n\n[Attached files:]\n- /workspace/uploads/incoming.csv'), skill)
    expect(parseUserMessageParts(sent)).toEqual({
      sender: 'Dana',
      mentions: [],
      silent: false,
      attachedFiles: ['/workspace/uploads/incoming.csv'],
      mountedFolders: [],
      dashboardContext: null,
      text: 'File the rows',
    })
  })

  it('leaves plain text untouched', () => {
    expect(parseUserMessageParts('just a message')).toEqual({
      sender: null,
      mentions: [],
      silent: false,
      attachedFiles: [],
      mountedFolders: [],
      dashboardContext: null,
      text: 'just a message',
    })
  })

  it('lifts sender, files, and folders from one message', () => {
    const raw = [
      '\\[Dana]: Check these',
      '',
      '[Mounted folders (read-write):]',
      '- /mounts/src (from /host/src)',
      '',
      '[Attached files:]',
      '- /workspace/uploads/file.md',
    ].join('\n')

    expect(parseUserMessageParts(raw)).toEqual({
      sender: 'Dana',
      mentions: [],
      silent: false,
      attachedFiles: ['/workspace/uploads/file.md'],
      mountedFolders: [{ containerPath: '/mounts/src', hostPath: '/host/src' }],
      dashboardContext: null,
      text: 'Check these',
    })
  })

  it('lifts the mentions block, before the files that follow it', () => {
    const raw = [
      '\\[Dana]: @Mike Smith look at this',
      '',
      '[Attached files:]',
      '- /workspace/uploads/file.md',
      '',
      '[Mentioned:]',
      '- @Mike Smith: teammate, mike@acme.com (user id u_mike1)',
      '(This message only notifies the teammates it tags. It is not a request to you, so do not act on it.)',
    ].join('\n')

    expect(parseUserMessageParts(raw)).toEqual({
      sender: 'Dana',
      mentions: [{ kind: 'user', id: 'u_mike1', name: 'Mike Smith', email: 'mike@acme.com' }],
      silent: true,
      attachedFiles: ['/workspace/uploads/file.md'],
      mountedFolders: [],
      dashboardContext: null,
      text: '@Mike Smith look at this',
    })
  })

  it('drops the dictation note the agent reads after the mentions block', () => {
    const raw = appendDictationNote([
      '\\[Dana]: @Mike Smith meet at to',
      '',
      '[Attached files:]',
      '- /workspace/uploads/file.md',
      '',
      '[Mentioned:]',
      '- @Mike Smith: teammate (user id u_mike1)',
    ].join('\n'))

    expect(parseUserMessageParts(raw)).toEqual({
      sender: 'Dana',
      mentions: [{ kind: 'user', id: 'u_mike1', name: 'Mike Smith' }],
      silent: false,
      attachedFiles: ['/workspace/uploads/file.md'],
      mountedFolders: [],
      dashboardContext: null,
      text: '@Mike Smith meet at to',
    })
  })

  it('folds a dashboard comment\'s context, and keeps its screenshot as an attachment', () => {
    const raw = appendDictationNote(appendAttachedFiles(
      appendDashboardCommentContext('Make the bars blue', '- Dashboard: "Sales"\n```text\n-1.0s [error] boom\n```'),
      ['/workspace/uploads/shot.png'],
    ))

    expect(parseUserMessageParts(raw)).toEqual({
      sender: null,
      mentions: [],
      silent: false,
      attachedFiles: ['/workspace/uploads/shot.png'],
      mountedFolders: [],
      dashboardContext: '- Dashboard: "Sales"\n```text\n-1.0s [error] boom\n```',
      text: 'Make the bars blue',
    })
  })
})
