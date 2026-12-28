/**
 * Request File Tool - Allows agents to request files from users
 *
 * This tool creates a pending request. The host releases it with the uploaded
 * file's path, or at once with a note that the answer arrives later as a
 * message (`pendingNote`).
 */

import { tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { inputManager, pendingNote } from '../input-manager'
import { ANSWER_ARRIVES_LATER, fileUploadedText } from '../request-answers'

export const requestFileTool = tool(
  'request_file',
  `Request a file from the user. The user will be prompted to upload a file through the UI.

Use this when you need the user to provide a file (document, image, data file, etc.) for processing.

${ANSWER_ARRIVES_LATER} The answer is the path where the uploaded file was saved in the workspace.

The user may also decline the request, optionally providing a reason.

Example usage:
- description: "Please upload the CSV file with sales data"
- description: "Please provide the logo image for the report" with fileTypes: ".png,.jpg,.svg"`,
  {
    description: z
      .string()
      .describe(
        "A short statement following the pattern 'Upload your {file description} so the agent can {purpose}.'. Never use first person. Must end with a period. Example: 'Upload your sales CSV so the agent can generate the quarterly report.'"
      ),
    fileTypes: z
      .string()
      .optional()
      .describe(
        'Accepted file types hint (e.g., ".csv,.xlsx" or "images"). This is advisory only.'
      ),
  },
  async (args) => {
    console.log(`[request_file] Requesting file: ${args.description}`)

    const toolUseId = inputManager.consumeCurrentToolUseId()

    if (!toolUseId) {
      console.error(
        '[request_file] No toolUseId available - PreToolUse hook may not have fired'
      )
      return {
        content: [
          {
            type: 'text' as const,
            text: 'Unable to process file request - no tool use ID available.',
          },
        ],
        isError: true,
      }
    }

    console.log(`[request_file] Using toolUseId: ${toolUseId}`)

    try {
      // Parked until the host releases it: the answer, a decline, or a pending note when a person answers later
      const filePath = await inputManager.createPendingWithType<string>(
        toolUseId,
        'file_request',
        { description: args.description, fileTypes: args.fileTypes }
      )
      const note = pendingNote(filePath)
      if (note !== null) return { content: [{ type: 'text' as const, text: note }] }

      console.log(`[request_file] File uploaded to: ${filePath}`)

      return {
        content: [
          {
            type: 'text' as const,
            text: fileUploadedText(filePath),
          },
        ],
      }
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error'
      console.log(
        `[request_file] File request failed: ${errorMessage}`
      )

      return {
        content: [
          {
            type: 'text' as const,
            text: `File request declined: ${errorMessage}. You may need to proceed without this file or ask the user for an alternative approach.`,
          },
        ],
        isError: true,
      }
    }
  }
)
