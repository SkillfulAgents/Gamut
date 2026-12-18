import { forkEntrySchema, forkStampSchema } from './transcript-entry-schema';

/**
 * The SDK's forkSession stamps the fork's last copied line with the fork time.
 * Give each copied line its source line's timestamp back. Lines that are not
 * copies, or whose source line is gone, stay verbatim.
 */
export function restoreSourceTimestamps(source: string, fork: string): string {
  const sourceTimestamps = new Map<string, string>();
  for (const line of source.split('\n')) {
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { continue; }
    const entry = forkEntrySchema.safeParse(raw);
    if (entry.success) sourceTimestamps.set(entry.data.uuid, entry.data.timestamp);
  }

  return fork.split('\n').map(line => {
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { return line; }
    const entry = forkEntrySchema.safeParse(raw);
    if (!entry.success || !entry.data.forkedFrom || typeof raw !== 'object' || raw === null) return line;
    const timestamp = sourceTimestamps.get(entry.data.forkedFrom.messageUuid);
    if (!timestamp || timestamp === entry.data.timestamp) return line;
    return JSON.stringify({ ...raw, timestamp });
  }).join('\n');
}

/**
 * A bounded fork must end on the requested source message, whatever a later
 * SDK does with `upToMessageId`: the last line the SDK copied is that message.
 * The lines it adds after the copies (a title, tool and data-flow records)
 * carry no stamp and are passed over, so a new kind of record does not fail
 * the fork; a copied line past the message does.
 */
export function verifyForkBoundary(fork: string, sessionId: string, messageUuid: string): void {
  const lines = fork.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let raw: unknown;
    try { raw = JSON.parse(lines[i]); } catch { break; }
    const line = forkStampSchema.safeParse(raw);
    if (!line.success) break;
    const from = line.data.forkedFrom;
    if (!from) continue;
    if (line.data.type === 'assistant' && from.sessionId === sessionId && from.messageUuid === messageUuid) return;
    break;
  }
  throw new Error('The fork does not end at the requested message');
}
