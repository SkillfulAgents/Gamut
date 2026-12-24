import { describe, expect, it } from 'vitest'
import { makeInvokeAgentTool } from './agents/invoke-agent'
import { scheduleTaskTool } from './schedule-task'
import { createWebhookEndpointTool, setupTriggerTool } from './webhook-triggers'

describe('model discovery', () => {
  for (const tool of [scheduleTaskTool, setupTriggerTool, createWebhookEndpointTool, makeInvokeAgentTool(() => 'caller')]) {
    it(`guides ${tool.name} to runnable models on the effective account`, () => {
      const { model } = tool.inputSchema
      expect(model.description).toContain('mcp__agents__list_models')
      expect(model.description).toContain('checksModel')
      expect(model.description).toContain('unavailable')
      expect(model.parse(undefined)).toBeUndefined()
    })
  }
})
