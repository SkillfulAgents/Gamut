import { memo } from 'react'
import { Bot } from 'lucide-react'
import type { Mention } from '@shared/lib/utils/mentions'
import type { UserSummary } from '@shared/lib/user-profile-schema'
import { isPreviewableImage } from '@renderer/lib/file-types'
import { useAgent } from '@renderer/hooks/use-agents'
import { AgentFace } from '@renderer/components/agents/agent-face'
import { AttachedImages } from '@renderer/components/messages/attached-images'
import { MessageErrorBoundary } from '@renderer/components/messages/message-error-boundary'
import { MarkdownBlock, PROSE_CLASS, SentAgo } from '@renderer/components/messages/message-item'
import { SentAttachmentChip } from '@renderer/components/messages/sent-attachment-chip'
import { UserAvatar } from '@renderer/components/ui/user-avatar'

/** Who wrote an entry: a person, or the agent under its own name. */
export type ThreadPerson = UserSummary & { name: string }

function AgentIcon({ agentSlug }: { agentSlug: string }) {
  const { data } = useAgent(agentSlug)
  return data?.avatar ? (
    <AgentFace agent={{ slug: agentSlug, avatar: data.avatar }} size={28} className="mt-0.5" />
  ) : (
    <Bot className="mt-0.5 size-7 shrink-0 p-1" />
  )
}

const NO_MENTIONS: readonly Mention[] = []
const NO_FILES: readonly string[] = []

interface ThreadEntryProps {
  /** The agent wrote it: its face stands where a person's avatar would. */
  agent?: boolean
  person: ThreadPerson
  createdAt: Date | string
  text: string
  /** Workspace paths it was sent with, drawn as a message bubble draws them. */
  files?: readonly string[]
  mentions?: readonly Mention[]
  agentSlug: string
  testId: string
}

/**
 * One message of a thread. People and the agent are drawn the same way, on the
 * left with avatar, name and time: a thread is a conversation among several
 * people, so no side of it is "mine".
 */
export const ThreadEntry = memo(function ThreadEntry({ agent, person, createdAt, text, files = NO_FILES, mentions = NO_MENTIONS, agentSlug, testId }: ThreadEntryProps) {
  const fileChips = files.filter((path) => !isPreviewableImage(path))
  const images = files.filter(isPreviewableImage)
  return (
    <div className="flex gap-2.5 px-4 py-2" data-testid={testId} data-author={agent ? 'agent' : 'person'}>
      {agent ? <AgentIcon agentSlug={agentSlug} /> : <UserAvatar user={person} size={28} className="mt-0.5" />}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-sm font-medium text-foreground" data-testid="thread-entry-author">{person.name}</span>
          <span className="shrink-0 text-xs">
            <SentAgo date={createdAt} />
          </span>
        </div>
        {text && (
          <div dir="auto" className={PROSE_CLASS}>
            <MessageErrorBoundary kind="message" raw={text}>
              <MarkdownBlock text={text} agentSlug={agentSlug} mentions={mentions} userMessage={!agent} />
            </MessageErrorBoundary>
          </div>
        )}
        {fileChips.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-2" data-testid="thread-files">
            {/* Keyed by position too: the same file can be attached twice. */}
            {fileChips.map((path, index) => (
              <SentAttachmentChip key={`${path}#${index}`} filePath={path} agentSlug={agentSlug} />
            ))}
          </div>
        )}
        {images.length > 0 && (
          <div className="mt-1.5">
            <AttachedImages
              images={images.map((path, index) => ({ key: `${path}#${index}`, filePath: path }))}
              agentSlug={agentSlug}
              align="start"
              data-testid="thread-images"
            />
          </div>
        )}
      </div>
    </div>
  )
})
