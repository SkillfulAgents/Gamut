import { withoutProviderCredentials } from './connection-runtime';
import { z } from 'zod';
import { agentCapabilityPoliciesSchema, speedLevelSchema } from './capability-policies';
import { globalInstructionsSchema } from './global-instructions';
import { preloadToolsetsSchema } from './preload-toolsets';

// Each host vendor id replaces just its own native tool. An empty pair uses both SDK tools.
export const sessionWebProvidersSchema = z.object({
  webSearchProvider: z.string().optional(),
  webFetchProvider: z.string().optional(),
});
export type SessionWebProviders = z.infer<typeof sessionWebProvidersSchema>;

export const sessionMetadataSchema = z
  .object({
    sessionId: z.string().min(1),
    claudeSessionId: z.string().min(1),
    workingDirectory: z.string().min(1),
    createdAt: z.string().min(1),
    lastActivity: z.string().min(1),
    // A host delete stopped the process but has not yet confirmed file removal.
    releasedForDeletion: z.boolean().optional(),
    // Reserved by the host without a transcript to resume on the first send.
    startFresh: z.boolean().optional(),
    systemPrompt: z.string().optional(),
    availableEnvVars: z.array(z.string()).optional(),
    model: z.string().optional(),
    llmProviderId: z.string().optional(),
    browserModel: z.string().optional(),
    dashboardBuilderModel: z.string().optional(),
    ...sessionWebProvidersSchema.shape,
    availableIntegrationFamilies: z.array(z.string()).optional(),
    maxOutputTokens: z.number().optional(),
    maxThinkingTokens: z.number().optional(),
    maxTurns: z.number().optional(),
    maxBudgetUsd: z.number().optional(),
    customEnvVars: z.record(z.string(), z.string()).transform(withoutProviderCredentials).optional(),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
    speed: speedLevelSchema,
    preloadToolsets: preloadToolsetsSchema,
    capabilityPolicies: agentCapabilityPoliciesSchema,
    globalInstructions: globalInstructionsSchema,
    sessionCapabilityGrants: z.array(z.enum(['subagents', 'workflows'])).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

// Parse the file envelope separately from each record so one session written
// by a newer build (or hand-edited badly) cannot discard every valid session.
export const persistedSessionsFileSchema = z.record(z.string(), z.unknown());

export type SessionMetadata = z.infer<typeof sessionMetadataSchema>;

// The host supplies the current agent limits, even when the parent started
// under different settings. Never accept session grants or arbitrary metadata.
export const boundedForkSchema = z.object({
  upToMessageId: z.string().uuid().nullable(),
  targetId: z.string().uuid(),
  defaults: sessionMetadataSchema.pick({
    maxTurns: true, maxOutputTokens: true, maxThinkingTokens: true,
    maxBudgetUsd: true, availableEnvVars: true, customEnvVars: true,
  }).strict().optional(),
}).strict();
export type BoundedFork = z.infer<typeof boundedForkSchema>;
