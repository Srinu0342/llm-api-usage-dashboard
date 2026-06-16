export type UsageSource = "claude" | "codex" | "copilot";

export interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface SessionSummary extends TokenTotals {
  source: UsageSource;
  sessionId: string;
  project: string;
  projectPath: string;
  filePath: string;
  firstTimestamp: string | null;
  lastTimestamp: string | null;
  models: string[];
  assistantMessages: number;
  userPrompts: number;
  toolCalls: number;
  gitBranch: string | null;
  version: string | null;
  title: string | null;
  estimatedCostUsd: number;
}

export interface DailyUsage extends TokenTotals {
  source: UsageSource;
  date: string; // YYYY-MM-DD
  estimatedCostUsd: number;
  sessions: number;
}

export interface ModelUsage extends TokenTotals {
  source: UsageSource;
  model: string;
  messages: number;
  estimatedCostUsd: number;
}

export interface ProjectUsage extends TokenTotals {
  source: UsageSource;
  project: string;
  sessions: number;
  estimatedCostUsd: number;
  lastActivity: string | null;
}

export interface SourceUsage extends TokenTotals {
  source: UsageSource;
  estimatedCostUsd: number;
  sessions: number;
  projects: number;
  assistantMessages: number;
  userPrompts: number;
}

export interface UsageReport {
  generatedAt: string;
  totals: TokenTotals & {
    estimatedCostUsd: number;
    sessions: number;
    projects: number;
    assistantMessages: number;
    userPrompts: number;
  };
  bySource: SourceUsage[];
  daily: DailyUsage[];
  byModel: ModelUsage[];
  byProject: ProjectUsage[];
  sessions: SessionSummary[];
}
