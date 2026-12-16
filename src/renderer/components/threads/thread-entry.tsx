import type { Citations } from '@shared/lib/utils/citations'
import type { Mention } from '@shared/lib/utils/mentions'
import { MarkdownBlock, PROSE_CLASS } from '@renderer/components/messages/message-item'
import { SentAttachmentChip } from '@renderer/components/messages/sent-attachment-chip'
import { AttachedImages } from '@renderer/components/messages/attached-images'
import { isPreviewableImage } from '@renderer/lib/file-types'
import { formatMessageTimeExact, formatShortAgo } from '@renderer/lib/message-time'
import { UserAvatar } from '@renderer/components/ui/user-avatar'
import type { ThreadPerson } from '@shared/lib/session-threads/thread-schema'
import { AgentFace } from '../agents/agent-face'
import { useAgent } from '@renderer/hooks/use-agents'
import { Bot } from 'lucide-react'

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
export const UNKNOWN_PERSON: ThreadPerson = { id: 'unknown', name: 'Former member' }

export function ThreadEntry({
  agent,
  citations,
  quoteSource,
  person,
  createdAt,
  text,
  files = NO_FILES,
  mentions = NO_MENTIONS,
  agentSlug,
  testId,
}: {
  agent?: boolean
  citations?: Citations
  quoteSource?: { agent: string; session: string; thread: string; id: string }
  person: ThreadPerson
  createdAt: Date | string
  text: string
  /** Workspace paths it was sent with, drawn as a message bubble draws them. */
  files?: readonly string[]
  mentions?: readonly Mention[]
  agentSlug: string
  testId: string
}) {
  const at = new Date(createdAt)
  const fileChips = files.filter((path) => !isPreviewableImage(path))
  const images = files.filter(isPreviewableImage)
  return (
    <div className="flex gap-2.5 px-4 py-2" data-testid={testId}>
      {agent ? <AgentIcon agentSlug={agentSlug} /> : <UserAvatar user={person} size={28} className="mt-0.5" />}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-sm font-medium text-foreground">{person.name}</span>
          <time
            className="shrink-0 text-xs text-muted-foreground"
            dateTime={at.toISOString()}
            title={formatMessageTimeExact(at)}
          >
            {formatShortAgo(at)}
          </time>
        </div>
        {text && (
          <div
            dir="auto"
            className={PROSE_CLASS}
            data-quote-source={quoteSource?.id}
            data-agent={quoteSource?.agent}
            data-session={quoteSource?.session}
            data-thread={quoteSource?.thread}
          >
            <MarkdownBlock text={text} agentSlug={agentSlug} mentions={mentions} citations={citations} />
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
}
