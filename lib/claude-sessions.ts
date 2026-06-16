import fs from "fs";
import path from "path";
import os from "os";
import readline from "readline";
import { estimateCostUsd } from "./pricing";
import type {
  DailyUsage,
  ModelUsage,
  ProjectUsage,
  SessionSummary,
  SourceUsage,
  UsageReport,
  UsageSource,
} from "./types";

const CLAUDE_PROJECTS_DIR =
  process.env.CLAUDE_PROJECTS_DIR ?? path.join(os.homedir(), ".claude", "projects");
const CODEX_SESSIONS_DIR =
  process.env.CODEX_SESSIONS_DIR ?? path.join(os.homedir(), ".codex", "sessions");
const CODEX_ARCHIVED_SESSIONS_DIR =
  process.env.CODEX_ARCHIVED_SESSIONS_DIR ??
  path.join(os.homedir(), ".codex", "archived_sessions");
const CODEX_SESSION_INDEX =
  process.env.CODEX_SESSION_INDEX ?? path.join(os.homedir(), ".codex", "session_index.jsonl");
const COPILOT_SESSION_STATE_DIR =
  process.env.COPILOT_SESSION_STATE_DIR ?? path.join(os.homedir(), ".copilot", "session-state");

interface PerModelTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  messages: number;
  estimatedCostUsd: number;
}

interface ParsedSession extends SessionSummary {
  perModel: Map<string, PerModelTotals>;
  perDay: Map<string, PerModelTotals>;
}

// Cache parsed sessions keyed by file path; re-parse only when mtime/size change.
const cache = new Map<string, { mtimeMs: number; size: number; session: ParsedSession }>();

function emptyPerModelTotals(): PerModelTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    messages: 0,
    estimatedCostUsd: 0,
  };
}

function shortPathLabel(cwd: string | null): string {
  if (!cwd) return "unknown";
  return path.basename(cwd) || cwd;
}

function projectLabel(dirName: string): string {
  // Directory names encode the cwd with "/" replaced by "-",
  // e.g. -Users-subhadiphazra-Desktop-clearroute → clearroute (best-effort tail).
  const parts = dirName.replace(/^-/, "").split("-");
  return parts.slice(-2).join("-") || dirName;
}

function extractTitle(content: unknown): string | null {
  let text: string | null = null;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const block = content.find(
      (b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string"
    );
    if (block) text = block.text;
  }
  if (!text) return null;
  const trimmed = text.trim();
  if (
    !trimmed ||
    trimmed.startsWith("<") || // command/caveat/system-reminder wrappers
    trimmed.startsWith("Caveat:")
  ) {
    return null;
  }
  return trimmed.length > 120 ? trimmed.slice(0, 117) + "..." : trimmed;
}

async function parseSessionFile(
  filePath: string,
  projectDir: string
): Promise<ParsedSession> {
  const session: ParsedSession = {
    source: "claude",
    sessionId: path.basename(filePath, ".jsonl"),
    project: projectLabel(projectDir),
    projectPath: projectDir,
    filePath,
    firstTimestamp: null,
    lastTimestamp: null,
    models: [],
    assistantMessages: 0,
    userPrompts: 0,
    toolCalls: 0,
    gitBranch: null,
    version: null,
    title: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    perModel: new Map(),
    perDay: new Map(),
  };

  const seenMessageIds = new Set<string>();
  const models = new Set<string>();

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    const ts = typeof entry.timestamp === "string" ? entry.timestamp : null;
    if (ts) {
      if (!session.firstTimestamp || ts < session.firstTimestamp) session.firstTimestamp = ts;
      if (!session.lastTimestamp || ts > session.lastTimestamp) session.lastTimestamp = ts;
    }
    if (!session.gitBranch && typeof entry.gitBranch === "string") {
      session.gitBranch = entry.gitBranch;
    }
    if (typeof entry.version === "string") session.version = entry.version;
    if (typeof entry.cwd === "string") session.projectPath = entry.cwd;

    const message = entry.message as
      | { id?: string; role?: string; model?: string; content?: unknown; usage?: Record<string, number> }
      | undefined;

    if (entry.type === "user" && message?.role === "user" && entry.isMeta !== true) {
      const title = extractTitle(message.content);
      if (title) {
        session.userPrompts += 1;
        if (!session.title) session.title = title;
      }
    }

    if (entry.type !== "assistant" || !message) continue;

    if (Array.isArray(message.content)) {
      session.toolCalls += message.content.filter(
        (b) => b && typeof b === "object" && b.type === "tool_use"
      ).length;
    }

    const usage = message.usage;
    if (!usage) continue;

    // The same API response can appear on multiple lines (one per content
    // block) sharing message.id — count its usage exactly once.
    const msgId = message.id;
    if (msgId) {
      if (seenMessageIds.has(msgId)) continue;
      seenMessageIds.add(msgId);
    }

    const model = message.model ?? "unknown";
    if (model === "<synthetic>") continue; // placeholder entries carry no real usage
    models.add(model);

    const input = usage.input_tokens ?? 0;
    const output = usage.output_tokens ?? 0;
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheCreate = usage.cache_creation_input_tokens ?? 0;
    const total = input + output + cacheRead + cacheCreate;
    const cost = estimateCostUsd(model, usage);

    session.assistantMessages += 1;
    session.inputTokens += input;
    session.outputTokens += output;
    session.cacheReadTokens += cacheRead;
    session.cacheCreationTokens += cacheCreate;
    session.totalTokens += total;
    session.estimatedCostUsd += cost;

    const bump = (map: Map<string, PerModelTotals>, key: string) => {
      const t = map.get(key) ?? emptyPerModelTotals();
      t.inputTokens += input;
      t.outputTokens += output;
      t.cacheReadTokens += cacheRead;
      t.cacheCreationTokens += cacheCreate;
      t.totalTokens += total;
      t.messages += 1;
      t.estimatedCostUsd += cost;
      map.set(key, t);
    };

    bump(session.perModel, model);
    if (ts) bump(session.perDay, ts.slice(0, 10));
  }

  session.models = [...models].sort();
  return session;
}

async function loadClaudeSessions(): Promise<ParsedSession[]> {
  let projectDirs: string[];
  try {
    projectDirs = fs
      .readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }

  const tasks: Promise<ParsedSession | null>[] = [];
  for (const dir of projectDirs) {
    const dirPath = path.join(CLAUDE_PROJECTS_DIR, dir);
    let files: string[];
    try {
      files = fs.readdirSync(dirPath).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const file of files) {
      const filePath = path.join(dirPath, file);
      tasks.push(
        (async () => {
          try {
            const stat = fs.statSync(filePath);
            const cached = cache.get(filePath);
            if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
              return cached.session;
            }
            const session = await parseSessionFile(filePath, dir);
            cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, session });
            return session;
          } catch {
            return null;
          }
        })()
      );
    }
  }

  const results = await Promise.all(tasks);
  return results.filter((s): s is ParsedSession => s !== null);
}

function readCodexSessionIndex(): Map<string, string> {
  const titles = new Map<string, string>();
  let text: string;
  try {
    text = fs.readFileSync(CODEX_SESSION_INDEX, "utf8");
  } catch {
    return titles;
  }

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
      if (typeof entry.id === "string" && typeof entry.thread_name === "string") {
        titles.set(entry.id, entry.thread_name);
      }
    } catch {
      continue;
    }
  }
  return titles;
}

function collectJsonlFiles(root: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectJsonlFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      files.push(fullPath);
    }
  }
  return files;
}

interface CodexTokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

interface CopilotModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

interface CopilotShutdownData {
  currentModel?: string;
  modelMetrics?: Record<string, { usage?: CopilotModelUsage; requests?: { count?: number } }>;
}

interface CopilotMetadata {
  customTitle?: string;
  firstUserMessage?: string;
  workspaceFolder?: { folderPath?: string };
  repositoryProperties?: { branchName?: string };
}

function codexTotals(usage: CodexTokenUsage | undefined) {
  const rawInput = usage?.input_tokens ?? 0;
  const cacheRead = usage?.cached_input_tokens ?? 0;
  const output = usage?.output_tokens ?? 0;
  const reasoning = usage?.reasoning_output_tokens ?? 0;
  return {
    inputTokens: Math.max(rawInput - cacheRead, 0),
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheCreationTokens: 0,
    reasoningTokens: reasoning,
    totalTokens: usage?.total_tokens ?? rawInput + output,
  };
}

async function parseCodexSessionFile(
  filePath: string,
  indexedTitles: Map<string, string>
): Promise<ParsedSession> {
  const session: ParsedSession = {
    source: "codex",
    sessionId: path.basename(filePath, ".jsonl"),
    project: "unknown",
    projectPath: "",
    filePath,
    firstTimestamp: null,
    lastTimestamp: null,
    models: [],
    assistantMessages: 0,
    userPrompts: 0,
    toolCalls: 0,
    gitBranch: null,
    version: null,
    title: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    perModel: new Map(),
    perDay: new Map(),
  };

  const models = new Set<string>();
  let currentModel = "unknown";
  let previousTotals = codexTotals(undefined);

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    const ts = typeof entry.timestamp === "string" ? entry.timestamp : null;
    if (ts) {
      if (!session.firstTimestamp || ts < session.firstTimestamp) session.firstTimestamp = ts;
      if (!session.lastTimestamp || ts > session.lastTimestamp) session.lastTimestamp = ts;
    }

    const payload = entry.payload as Record<string, unknown> | undefined;
    if (!payload) continue;

    if (entry.type === "session_meta") {
      if (typeof payload.id === "string") {
        session.sessionId = payload.id;
        session.title = indexedTitles.get(payload.id) ?? session.title;
      }
      if (typeof payload.cwd === "string") {
        session.projectPath = payload.cwd;
        session.project = shortPathLabel(payload.cwd);
      }
      if (typeof payload.cli_version === "string") session.version = payload.cli_version;
    }

    if (entry.type === "turn_context") {
      if (typeof payload.model === "string") {
        currentModel = payload.model;
        models.add(currentModel);
      }
      if (typeof payload.cwd === "string") {
        session.projectPath = payload.cwd;
        session.project = shortPathLabel(payload.cwd);
      }
    }

    if (entry.type === "event_msg" && payload.type === "user_message") {
      session.userPrompts += 1;
      if (!session.title) {
        const message = payload.message;
        const title = typeof message === "string" ? extractTitle(message) : null;
        if (title) session.title = title;
      }
    }

    if (entry.type === "event_msg" && payload.type === "agent_message") {
      session.assistantMessages += 1;
    }

    if (entry.type === "response_item" && payload.type === "function_call") {
      session.toolCalls += 1;
    }

    if (entry.type !== "event_msg" || payload.type !== "token_count") continue;
    const info = payload.info as { total_token_usage?: CodexTokenUsage } | undefined;
    const totals = codexTotals(info?.total_token_usage);
    const delta = {
      inputTokens: Math.max(totals.inputTokens - previousTotals.inputTokens, 0),
      outputTokens: Math.max(totals.outputTokens - previousTotals.outputTokens, 0),
      cacheReadTokens: Math.max(totals.cacheReadTokens - previousTotals.cacheReadTokens, 0),
      cacheCreationTokens: 0,
      reasoningTokens: Math.max(totals.reasoningTokens - previousTotals.reasoningTokens, 0),
      totalTokens: Math.max(totals.totalTokens - previousTotals.totalTokens, 0),
    };
    previousTotals = totals;

    session.inputTokens = totals.inputTokens;
    session.outputTokens = totals.outputTokens;
    session.cacheReadTokens = totals.cacheReadTokens;
    session.cacheCreationTokens = totals.cacheCreationTokens;
    session.reasoningTokens = totals.reasoningTokens;
    session.totalTokens = totals.totalTokens;

    const bump = (map: Map<string, PerModelTotals>, key: string) => {
      const t = map.get(key) ?? emptyPerModelTotals();
      t.inputTokens += delta.inputTokens;
      t.outputTokens += delta.outputTokens;
      t.cacheReadTokens += delta.cacheReadTokens;
      t.reasoningTokens += delta.reasoningTokens;
      t.totalTokens += delta.totalTokens;
      t.messages += 1;
      map.set(key, t);
    };

    bump(session.perModel, currentModel);
    if (ts) bump(session.perDay, ts.slice(0, 10));
  }

  session.models = [...models].sort();
  if (!session.projectPath) session.projectPath = path.dirname(filePath);
  return session;
}

async function loadCodexSessions(): Promise<ParsedSession[]> {
  const indexedTitles = readCodexSessionIndex();
  const files = [
    ...collectJsonlFiles(CODEX_SESSIONS_DIR),
    ...collectJsonlFiles(CODEX_ARCHIVED_SESSIONS_DIR),
  ];

  const tasks = files.map(async (filePath): Promise<ParsedSession | null> => {
    try {
      const stat = fs.statSync(filePath);
      const cached = cache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.session;
      }
      const session = await parseCodexSessionFile(filePath, indexedTitles);
      cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, session });
      return session;
    } catch {
      return null;
    }
  });

  const results = await Promise.all(tasks);
  return results.filter((s): s is ParsedSession => s !== null);
}

function readCopilotMetadata(sessionDir: string): CopilotMetadata | null {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(sessionDir, "vscode.metadata.json"), "utf8")
    ) as CopilotMetadata;
  } catch {
    return null;
  }
}

function applyCopilotUsageTotals(
  target: PerModelTotals,
  usage: CopilotModelUsage,
  messages: number
) {
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheCreate = usage.cacheWriteTokens ?? 0;
  const rawInput = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const reasoning = usage.reasoningTokens ?? 0;

  target.inputTokens += Math.max(rawInput - cacheRead - cacheCreate, 0);
  target.outputTokens += output;
  target.cacheReadTokens += cacheRead;
  target.cacheCreationTokens += cacheCreate;
  target.reasoningTokens += reasoning;
  target.totalTokens += rawInput + output;
  target.messages += messages;
}

async function parseCopilotSessionFile(filePath: string): Promise<ParsedSession> {
  const sessionDir = path.dirname(filePath);
  const metadata = readCopilotMetadata(sessionDir);
  const session: ParsedSession = {
    source: "copilot",
    sessionId: path.basename(sessionDir),
    project: shortPathLabel(metadata?.workspaceFolder?.folderPath ?? null),
    projectPath: metadata?.workspaceFolder?.folderPath ?? sessionDir,
    filePath,
    firstTimestamp: null,
    lastTimestamp: null,
    models: [],
    assistantMessages: 0,
    userPrompts: 0,
    toolCalls: 0,
    gitBranch: metadata?.repositoryProperties?.branchName ?? null,
    version: null,
    title: metadata?.customTitle ?? extractTitle(metadata?.firstUserMessage),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    perModel: new Map(),
    perDay: new Map(),
  };

  const models = new Set<string>();
  let currentModel = "unknown";
  let latestShutdownDate: string | null = null;
  let latestShutdownTotals: Map<string, PerModelTotals> | null = null;
  const fallbackTotals = new Map<string, PerModelTotals>();
  const fallbackDaily = new Map<string, PerModelTotals>();

  const bumpFallback = (map: Map<string, PerModelTotals>, key: string, outputTokens: number) => {
    const t = map.get(key) ?? emptyPerModelTotals();
    t.outputTokens += outputTokens;
    t.totalTokens += outputTokens;
    t.messages += 1;
    map.set(key, t);
  };

  const rl = readline.createInterface({
    input: fs.createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    const ts = typeof entry.timestamp === "string" ? entry.timestamp : null;
    if (ts) {
      if (!session.firstTimestamp || ts < session.firstTimestamp) session.firstTimestamp = ts;
      if (!session.lastTimestamp || ts > session.lastTimestamp) session.lastTimestamp = ts;
    }

    const data = entry.data as Record<string, unknown> | undefined;
    if (!data) continue;

    if (entry.type === "session.start" || entry.type === "session.resume") {
      if (typeof data.selectedModel === "string") {
        currentModel = data.selectedModel;
        models.add(currentModel);
      }
      if (entry.type === "session.start") {
        if (typeof data.sessionId === "string") session.sessionId = data.sessionId;
        if (typeof data.copilotVersion === "string") session.version = data.copilotVersion;
        const context = data.context as { cwd?: unknown; branch?: unknown } | undefined;
        if (typeof context?.cwd === "string") {
          session.projectPath = context.cwd;
          session.project = shortPathLabel(context.cwd);
        }
        if (!session.gitBranch && typeof context?.branch === "string") {
          session.gitBranch = context.branch;
        }
      }
    }

    if (entry.type === "user.message") {
      session.userPrompts += 1;
      if (!session.title && typeof data.content === "string") {
        session.title = extractTitle(data.content);
      }
    }

    if (entry.type === "assistant.message") {
      session.assistantMessages += 1;
      const outputTokens = typeof data.outputTokens === "number" ? data.outputTokens : 0;
      if (outputTokens > 0) {
        bumpFallback(fallbackTotals, currentModel, outputTokens);
        if (ts) bumpFallback(fallbackDaily, ts.slice(0, 10), outputTokens);
      }
      const toolRequests = data.toolRequests;
      if (Array.isArray(toolRequests)) session.toolCalls += toolRequests.length;
    }

    if (entry.type !== "session.shutdown") continue;
    const shutdown = data as CopilotShutdownData;
    if (typeof shutdown.currentModel === "string") {
      currentModel = shutdown.currentModel;
      models.add(currentModel);
    }

    const totals = new Map<string, PerModelTotals>();
    for (const [model, metric] of Object.entries(shutdown.modelMetrics ?? {})) {
      models.add(model);
      const usage = metric.usage;
      if (!usage) continue;
      const t = emptyPerModelTotals();
      applyCopilotUsageTotals(t, usage, metric.requests?.count ?? 0);
      totals.set(model, t);
    }

    if (totals.size > 0) {
      latestShutdownTotals = totals;
      latestShutdownDate = ts?.slice(0, 10) ?? null;
    }
  }

  const modelTotals = latestShutdownTotals ?? fallbackTotals;
  for (const [model, t] of modelTotals) {
    session.inputTokens += t.inputTokens;
    session.outputTokens += t.outputTokens;
    session.cacheReadTokens += t.cacheReadTokens;
    session.cacheCreationTokens += t.cacheCreationTokens;
    session.reasoningTokens += t.reasoningTokens;
    session.totalTokens += t.totalTokens;
    session.perModel.set(model, t);
  }

  if (latestShutdownTotals && latestShutdownDate) {
    const dayTotals = emptyPerModelTotals();
    for (const t of latestShutdownTotals.values()) {
      dayTotals.inputTokens += t.inputTokens;
      dayTotals.outputTokens += t.outputTokens;
      dayTotals.cacheReadTokens += t.cacheReadTokens;
      dayTotals.cacheCreationTokens += t.cacheCreationTokens;
      dayTotals.reasoningTokens += t.reasoningTokens;
      dayTotals.totalTokens += t.totalTokens;
      dayTotals.messages += t.messages;
    }
    session.perDay.set(latestShutdownDate, dayTotals);
  } else {
    session.perDay = fallbackDaily;
  }

  session.models = [...models].sort();
  return session;
}

async function loadCopilotSessions(): Promise<ParsedSession[]> {
  const files = collectJsonlFiles(COPILOT_SESSION_STATE_DIR).filter(
    (filePath) => path.basename(filePath) === "events.jsonl"
  );

  const tasks = files.map(async (filePath): Promise<ParsedSession | null> => {
    try {
      const stat = fs.statSync(filePath);
      const cached = cache.get(filePath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.session;
      }
      const session = await parseCopilotSessionFile(filePath);
      cache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, session });
      return session;
    } catch {
      return null;
    }
  });

  const results = await Promise.all(tasks);
  return results.filter((s): s is ParsedSession => s !== null);
}

function emptySourceUsage(source: UsageSource): SourceUsage {
  return {
    source,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    sessions: 0,
    projects: 0,
    assistantMessages: 0,
    userPrompts: 0,
  };
}

export async function buildUsageReport(): Promise<UsageReport> {
  const sessions = [
    ...(await loadClaudeSessions()),
    ...(await loadCodexSessions()),
    ...(await loadCopilotSessions()),
  ];

  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    sessions: 0,
    projects: 0,
    assistantMessages: 0,
    userPrompts: 0,
  };

  const byModel = new Map<string, ModelUsage>();
  const byProject = new Map<string, ProjectUsage>();
  const bySource = new Map<UsageSource, SourceUsage>();
  const daily = new Map<string, DailyUsage & { sessionIds: Set<string> }>();

  for (const s of sessions) {
    if (s.assistantMessages === 0 && s.userPrompts === 0) continue;
    totals.sessions += 1;
    totals.inputTokens += s.inputTokens;
    totals.outputTokens += s.outputTokens;
    totals.cacheReadTokens += s.cacheReadTokens;
    totals.cacheCreationTokens += s.cacheCreationTokens;
    totals.reasoningTokens += s.reasoningTokens;
    totals.totalTokens += s.totalTokens;
    totals.estimatedCostUsd += s.estimatedCostUsd;
    totals.assistantMessages += s.assistantMessages;
    totals.userPrompts += s.userPrompts;

    const sourceTotals = bySource.get(s.source) ?? emptySourceUsage(s.source);
    sourceTotals.sessions += 1;
    sourceTotals.inputTokens += s.inputTokens;
    sourceTotals.outputTokens += s.outputTokens;
    sourceTotals.cacheReadTokens += s.cacheReadTokens;
    sourceTotals.cacheCreationTokens += s.cacheCreationTokens;
    sourceTotals.reasoningTokens += s.reasoningTokens;
    sourceTotals.totalTokens += s.totalTokens;
    sourceTotals.estimatedCostUsd += s.estimatedCostUsd;
    sourceTotals.assistantMessages += s.assistantMessages;
    sourceTotals.userPrompts += s.userPrompts;
    bySource.set(s.source, sourceTotals);

    for (const [model, t] of s.perModel) {
      const key = `${s.source}:${model}`;
      const m =
        byModel.get(key) ??
        ({
          source: s.source,
          model,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          messages: 0,
          estimatedCostUsd: 0,
        } satisfies ModelUsage);
      m.inputTokens += t.inputTokens;
      m.outputTokens += t.outputTokens;
      m.cacheReadTokens += t.cacheReadTokens;
      m.cacheCreationTokens += t.cacheCreationTokens;
      m.reasoningTokens += t.reasoningTokens;
      m.totalTokens += t.totalTokens;
      m.messages += t.messages;
      m.estimatedCostUsd += t.estimatedCostUsd;
      byModel.set(key, m);
    }

    const projectKey = `${s.source}:${s.project}`;
    const p =
      byProject.get(projectKey) ??
      ({
        source: s.source,
        project: s.project,
        sessions: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        lastActivity: null,
      } satisfies ProjectUsage);
    p.sessions += 1;
    p.inputTokens += s.inputTokens;
    p.outputTokens += s.outputTokens;
    p.cacheReadTokens += s.cacheReadTokens;
    p.cacheCreationTokens += s.cacheCreationTokens;
    p.reasoningTokens += s.reasoningTokens;
    p.totalTokens += s.totalTokens;
    p.estimatedCostUsd += s.estimatedCostUsd;
    if (s.lastTimestamp && (!p.lastActivity || s.lastTimestamp > p.lastActivity)) {
      p.lastActivity = s.lastTimestamp;
    }
    byProject.set(projectKey, p);

    for (const [date, t] of s.perDay) {
      const dailyKey = `${s.source}:${date}`;
      const d =
        daily.get(dailyKey) ??
        Object.assign(
          {
            source: s.source,
            date,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheCreationTokens: 0,
            reasoningTokens: 0,
            totalTokens: 0,
            estimatedCostUsd: 0,
            sessions: 0,
          },
          { sessionIds: new Set<string>() }
        );
      d.inputTokens += t.inputTokens;
      d.outputTokens += t.outputTokens;
      d.cacheReadTokens += t.cacheReadTokens;
      d.cacheCreationTokens += t.cacheCreationTokens;
      d.reasoningTokens += t.reasoningTokens;
      d.totalTokens += t.totalTokens;
      d.estimatedCostUsd += t.estimatedCostUsd;
      d.sessionIds.add(s.sessionId);
      daily.set(dailyKey, d);
    }
  }

  totals.projects = byProject.size;
  for (const sourceTotals of bySource.values()) {
    sourceTotals.projects = new Set(
      sessions.filter((s) => s.source === sourceTotals.source).map((s) => s.project)
    ).size;
  }

  const sessionSummaries: SessionSummary[] = sessions
    .filter((s) => s.assistantMessages > 0 || s.userPrompts > 0)
    .map((s) => {
      const { perModel: _pm, perDay: _pd, ...summary } = s;
      void _pm;
      void _pd;
      return summary;
    })
    .sort((a, b) => (b.lastTimestamp ?? "").localeCompare(a.lastTimestamp ?? ""));

  return {
    generatedAt: new Date().toISOString(),
    totals,
    bySource: [...bySource.values()].sort((a, b) => a.source.localeCompare(b.source)),
    daily: [...daily.values()]
      .map(({ sessionIds, ...d }) => ({ ...d, sessions: sessionIds.size }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    byModel: [...byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens),
    byProject: [...byProject.values()].sort(
      (a, b) => b.totalTokens - a.totalTokens
    ),
    sessions: sessionSummaries,
  };
}
