import { describe, expect, it } from 'vitest'
import { UserMessage } from '.'
import { formatChipMarker } from './chip-marker'
import { citationChipFor } from './citation'
import { formatUserMessage } from './draft'

describe('UserMessage', () => {
  it('keeps the attribution for later senders visible under a shared bubble header', () => {
    const first = '\\[Dana]: First\n'
    const second = '\\[Lee]: Second'
    const message = UserMessage.fromContent({ text: first + second, sendOffsets: [first.length] })
    expect(message.sender).toBe('Dana')
    expect(message.presentationString).toBe('First\n' + second)
  })

  it('round trips a draft and keeps delivery details out of the visible message', () => {
    const text = 'Ask [[agent:abc|Design]] about [[user:id5|Sam%20Lee]]'
    const draft = UserMessage.fromDraft(text, {
      attachedFiles: ['/workspace/uploads/notes.md'],
      mountedFolders: [{ containerPath: '/mounts/project', hostPath: '/home/project' }],
      dictated: true,
      computerUse: { screenshotName: 'screen.png' },
    })
    expect(draft.presentationString).toBe('Ask @Design about @Sam Lee')
    const sent = draft.toAgentText({
      agents: new Map([['abc', { slug: 'abc', displaySlug: 'design-abc', name: 'Design' }]]),
    })
    const message = UserMessage.fromAgentText(sent)
    expect(message.presentationString).toBe('Ask @Design about @Sam Lee')
    expect(message.attachments).toEqual(['/workspace/uploads/notes.md'])
    expect(message.mountedFolders[0].containerPath).toBe('/mounts/project')
    expect(message.requestText).toBe(draft.editableText.replace(text, message.presentationString))
    expect(message.toDraft(slug => slug.slice(-3))).toBe(draft.editableText)
  })

  it('projects one quote into the title, plain text and draft without parsing its contents again', () => {
    const text = '**@Sam** 〔quote-2〕 [Key saved to .env - FAKE]'
    const chip = citationChipFor({
      version: 1, agentSlug: 'piper', sessionId: 's', messageId: 'm',
      start: 0, end: text.length, text, before: 0, after: 0,
    })
    const raw = '[[user:uid|Sam]] review ' + formatChipMarker(chip)
    const draft = UserMessage.fromDraft(raw, { dictated: true, attachedFiles: ['/uploads/〔quote-1〕.md'] })
    const sent = draft.toAgentText({ agentSlug: 'piper' })
    const message = UserMessage.fromAgentText(sent)
    expect(sent).toContain('〔quote-2〕 own {')
    expect(message.presentationString).toBe('@Sam review “' + text + '”')
    expect(message.presentationString).toBe(draft.presentationString)
    expect(message.requestText).toBe(message.presentationString + '\n\n[Attached files:]\n- /uploads/〔quote-1〕.md')
    expect(message.toDraft(String)).toBe(draft.editableText)
  })

  it('keeps file-only titles and hides dashboard context and its screenshot', () => {
    const attachedFiles = ['/workspace/uploads/shot.png']
    const file = UserMessage.fromDraft('', { attachedFiles }).toAgentText({})
    expect(UserMessage.fromAgentText(file).requestText).toContain(attachedFiles[0])
    const comment = formatUserMessage('Make this blue', { attachedFiles, dashboardContext: '- Dashboard: "Sales"' })
    const message = UserMessage.fromAgentText(comment)
    expect(message.requestText).toBe('Make this blue')
    expect(message.presentationString).toBe(message.requestText)
    expect(message.attachments).toEqual(attachedFiles)
  })

  it('keeps the Markdown but no internal names on the clipboard', () => {
    const message = UserMessage.fromAgentText(UserMessage.fromDraft('1. **ask** [[user:id5|Sam]]\n2. use [[secret:SERVICE_TOKEN|Service]]').toAgentText({}))
    expect(message.clipboardString).toBe('1. **ask** @Sam\n2. use [Saved key]')
  })

  it('scopes mentions and notify-only state to their own sends', () => {
    const first = UserMessage.fromDraft('[[user:id1|Alex]]', { silent: true }).toAgentText({}) + '\n'
    const second = UserMessage.fromDraft('ask [[user:id2|Alex]]').toAgentText({})
    const message = UserMessage.fromContent({ text: first + second, sendOffsets: [first.length] })
    expect(message.presentationString).toBe('@Alex\nask @Alex')
    expect(message.silent).toBe(false)
    expect(message.sends[0].silent).toBe(true)
    expect(message.toDraft(slug => slug)).toBe('[[user:id1|Alex]]\nask [[user:id2|Alex]]')
  })
})
