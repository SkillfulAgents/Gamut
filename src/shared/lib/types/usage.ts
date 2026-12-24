interface UsageSubtotal {
  cost: number
  totalTokens: number
  /** Cost includes only the priced portion of this row. */
  priceMissing?: boolean
}

export interface UsageByAgent extends UsageSubtotal {
  agentSlug: string
  agentName: string
}

export interface UsageByModel extends UsageSubtotal {
  model: string
}

export interface DailyUsageEntry {
  date: string
  totalCost: number
  totalTokens: number
  byAgent: UsageByAgent[]
  byModel: UsageByModel[]
}

export interface UsageResponse {
  daily: DailyUsageEntry[]
  /** At least one agent or part of a transcript could not be read. */
  usageIncomplete?: boolean
  /** Some reported usage has no applicable rate. Tokens still count. */
  priceMissing?: boolean
}

export interface SessionUsageTotals {
  totalCost: number
  totalTokens: number
  priceMissing: boolean
  usageIncomplete: boolean
}
