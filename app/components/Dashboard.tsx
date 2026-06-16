"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type {
  DailyUsage,
  SessionSummary,
  SourceUsage,
  UsageReport,
  UsageSource,
} from "@/lib/types";
import {
  formatDuration,
  formatRelative,
  formatTokens,
  shortModel,
} from "@/lib/format";

const COLORS = ["#d97757", "#6a9bcc", "#7fb069", "#c9a227", "#9b7ec8", "#cc6a8a", "#5fb3a1"];

const REFRESH_MS = 30_000;

type SortKey = "lastTimestamp" | "totalTokens" | "outputTokens" | "userPrompts";
type HarnessFilter = "all" | UsageSource;

export default function Dashboard() {
  const [report, setReport] = useState<UsageReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [harnessFilter, setHarnessFilter] = useState<HarnessFilter>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [sortKey, setSortKey] = useState<SortKey>("lastTimestamp");
  const [lastFetched, setLastFetched] = useState<Date | null>(null);

  const fetchReport = useCallback(async () => {
    try {
      const res = await fetch("/api/usage", { cache: "no-store" });
      if (!res.ok) throw new Error(`API returned ${res.status}`);
      setReport(await res.json());
      setError(null);
      setLastFetched(new Date());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load usage data");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Defer the initial fetch so setState never runs synchronously in the effect.
    const initial = setTimeout(fetchReport, 0);
    const id = setInterval(fetchReport, REFRESH_MS);
    return () => {
      clearTimeout(initial);
      clearInterval(id);
    };
  }, [fetchReport]);

  const filteredSessions = useMemo(() => {
    if (!report) return [];
    const list =
      projectFilter === "all"
        ? report.sessions
        : report.sessions.filter((s) => s.project === projectFilter);
    const harnessFiltered =
      harnessFilter === "all" ? list : list.filter((s) => s.source === harnessFilter);
    return [...harnessFiltered].sort((a, b) => {
      if (sortKey === "lastTimestamp") {
        return (b.lastTimestamp ?? "").localeCompare(a.lastTimestamp ?? "");
      }
      return (b[sortKey] as number) - (a[sortKey] as number);
    });
  }, [report, projectFilter, harnessFilter, sortKey]);

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center text-zinc-400">
        Scanning Claude, Codex, and Copilot sessions...
      </div>
    );
  }

  if (error && !report) {
    return (
      <div className="flex h-screen items-center justify-center text-red-400">
        {error}
      </div>
    );
  }

  if (!report) return null;

  const activeTotals =
    harnessFilter === "all"
      ? report.totals
      : report.bySource.find((s) => s.source === harnessFilter) ?? emptySourceTotals(harnessFilter);
  const dailyRows = combineDaily(
    report.daily.filter((d) => harnessFilter === "all" || d.source === harnessFilter)
  );
  const modelRows = report.byModel.filter((m) => harnessFilter === "all" || m.source === harnessFilter);
  const projectRows = report.byProject.filter(
    (p) => harnessFilter === "all" || p.source === harnessFilter
  );
  const projectOptions = [...new Set(projectRows.map((p) => p.project))].sort();

  const dailyChart = dailyRows.slice(-30).map((d) => ({
    date: d.date.slice(5),
    "cache read": d.cacheReadTokens,
    "cache write": d.cacheCreationTokens,
    input: d.inputTokens,
    output: d.outputTokens,
    reasoning: d.reasoningTokens,
  }));
  const modelChart = modelRows.map((m) => ({
    name: `${sourceLabel(m.source)} · ${shortModel(m.model)}`,
    value: m.totalTokens,
    messages: m.messages,
  }));
  const projectChart = projectRows.slice(0, 10).map((p) => ({
    name: harnessFilter === "all" ? `${sourceLabel(p.source)} · ${p.project}` : p.project,
    tokens: p.totalTokens,
    sessions: p.sessions,
  }));
  const liveFrom =
    harnessFilter === "claude"
      ? [{ label: "Claude", path: "~/.claude/projects" }]
      : harnessFilter === "codex"
        ? [{ label: "Codex", path: "~/.codex/sessions" }]
        : harnessFilter === "copilot"
          ? [{ label: "Copilot", path: "~/.copilot/session-state" }]
        : [
            { label: "Claude", path: "~/.claude/projects" },
            { label: "Codex", path: "~/.codex/sessions" },
            { label: "Copilot", path: "~/.copilot/session-state" },
          ];

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <header className="sticky top-0 z-20 -mx-6 mb-8 flex flex-wrap items-end justify-between gap-4 border-b border-zinc-900/80 bg-zinc-950/95 px-6 py-6 backdrop-blur">
        <div>
          <h1 className="text-2xl font-semibold text-zinc-100">
            Token Usage
          </h1>
          <p className="mt-1 text-sm text-zinc-500">
            Live from{" "}
            {liveFrom.map((source, index) => (
              <span key={source.path}>
                {index > 0 && " + "}
                {source.label} <code className="text-zinc-400">{source.path}</code>
              </span>
            ))}
            {lastFetched && <> · refreshed {lastFetched.toLocaleTimeString()}</>}
            {" · auto-refreshes every 30s"}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <select
            value={harnessFilter}
            onChange={(e) => {
              setHarnessFilter(e.target.value as HarnessFilter);
              setProjectFilter("all");
            }}
            className="rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-zinc-200"
            aria-label="Harness"
          >
            <option value="all">All harnesses</option>
            <option value="claude">Claude</option>
            <option value="codex">Codex</option>
            <option value="copilot">Copilot</option>
          </select>
          <button
            onClick={fetchReport}
            className="rounded-lg border border-zinc-700 bg-zinc-800 px-4 py-2 text-sm text-zinc-200 transition hover:bg-zinc-700"
          >
            Refresh now
          </button>
        </div>
      </header>

      {/* Stat cards */}
      <div className="mb-8 grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-6">
        <StatCard label="Sessions" value={String(activeTotals.sessions)} />
        <StatCard label="Projects" value={String(activeTotals.projects)} />
        <StatCard label="Total tokens" value={formatTokens(activeTotals.totalTokens)} accent />
        <StatCard label="Output tokens" value={formatTokens(activeTotals.outputTokens)} />
        <StatCard
          label="Cache read"
          value={formatTokens(activeTotals.cacheReadTokens)}
        />
        <StatCard label="Prompts sent" value={String(activeTotals.userPrompts)} />
      </div>

      {/* Charts */}
      <div className="mb-8 grid gap-6 lg:grid-cols-3">
        <Panel title="Daily tokens (last 30 active days)" className="lg:col-span-2">
          <ResponsiveContainer width="100%" height={260}>
            <BarChart data={dailyChart}>
              <CartesianGrid strokeDasharray="3 3" stroke="#3f3f46" />
              <XAxis dataKey="date" stroke="#71717a" fontSize={11} />
              <YAxis stroke="#71717a" fontSize={11} tickFormatter={(v) => formatTokens(v)} />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={(v) => formatTokens(Number(v))}
              />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar dataKey="cache read" stackId="t" fill="#52525b" />
              <Bar dataKey="cache write" stackId="t" fill="#6a9bcc" />
              <Bar dataKey="input" stackId="t" fill="#c9a227" />
              <Bar dataKey="output" stackId="t" fill="#d97757" radius={[3, 3, 0, 0]} />
              <Bar dataKey="reasoning" stackId="t" fill="#9b7ec8" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>

        <Panel title="Tokens by model">
          <ResponsiveContainer width="100%" height={260}>
            <PieChart>
              <Pie
                data={modelChart}
                dataKey="value"
                nameKey="name"
                innerRadius={55}
                outerRadius={90}
                paddingAngle={2}
              >
                {modelChart.map((_, i) => (
                  <Cell key={i} fill={COLORS[i % COLORS.length]} stroke="none" />
                ))}
              </Pie>
              <Tooltip contentStyle={tooltipStyle} formatter={(v) => formatTokens(Number(v))} />
              <Legend wrapperStyle={{ fontSize: 12 }} />
            </PieChart>
          </ResponsiveContainer>
        </Panel>
      </div>

      <div className="mb-8">
        <Panel title="Tokens by project">
          <ResponsiveContainer width="100%" height={Math.max(180, projectChart.length * 36)}>
            <BarChart data={projectChart} layout="vertical" margin={{ left: 30 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#3f3f46" horizontal={false} />
              <XAxis type="number" stroke="#71717a" fontSize={11} tickFormatter={(v) => formatTokens(v)} />
              <YAxis type="category" dataKey="name" stroke="#a1a1aa" fontSize={12} width={170} />
              <Tooltip contentStyle={tooltipStyle} formatter={(v) => formatTokens(Number(v))} />
              <Bar dataKey="tokens" fill="#d97757" radius={[0, 3, 3, 0]} barSize={18} />
            </BarChart>
          </ResponsiveContainer>
        </Panel>
      </div>

      {/* Sessions table */}
      <Panel
        title={`Sessions (${filteredSessions.length})`}
        actions={
          <div className="flex gap-2">
            <select
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
              className="rounded-md border border-zinc-700 bg-zinc-800 px-2 py-1 text-xs text-zinc-200"
            >
              <option value="all">All projects</option>
              {projectOptions.map((project) => (
                <option key={project} value={project}>
                  {project}
                </option>
              ))}
            </select>
            <select
              value={sortKey}
              onChange={(e) => setSortKey(e.target.value as SortKey)}
              className="rounded-md border border-zinc-700 bg-zinc-800 px-2 py-1 text-xs text-zinc-200"
            >
              <option value="lastTimestamp">Most recent</option>
              <option value="totalTokens">Most total tokens</option>
              <option value="outputTokens">Most output tokens</option>
              <option value="userPrompts">Most prompts</option>
            </select>
          </div>
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-zinc-800 text-xs uppercase tracking-wide text-zinc-500">
                <th className="py-2 pr-4">Session</th>
                <th className="py-2 pr-4">Harness</th>
                <th className="py-2 pr-4">Project</th>
                <th className="py-2 pr-4">Model</th>
                <th className="py-2 pr-4 text-right">Prompts</th>
                <th className="py-2 pr-4 text-right">In / Out / Reason</th>
                <th className="py-2 pr-4 text-right">Cache R/W</th>
                <th className="py-2 pr-4 text-right">Duration</th>
                <th className="py-2 text-right">Last active</th>
              </tr>
            </thead>
            <tbody>
              {filteredSessions.map((s) => (
                <SessionRow key={s.filePath} session={s} />
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

    </div>
  );
}

function SessionRow({ session: s }: { session: SessionSummary }) {
  return (
    <tr className="border-b border-zinc-800/60 hover:bg-zinc-800/40">
      <td className="max-w-xs py-2.5 pr-4">
        <div className="truncate text-zinc-200" title={s.title ?? s.sessionId}>
          {s.title ?? <span className="text-zinc-500 italic">(no prompt)</span>}
        </div>
        <div className="truncate font-mono text-[10px] text-zinc-600">{s.sessionId}</div>
      </td>
      <td className="py-2.5 pr-4 text-zinc-400">{sourceLabel(s.source)}</td>
      <td className="py-2.5 pr-4 text-zinc-400">{s.project}</td>
      <td className="py-2.5 pr-4 text-zinc-400">
        {s.models.map(shortModel).join(", ") || "—"}
      </td>
      <td className="py-2.5 pr-4 text-right text-zinc-300">{s.userPrompts}</td>
      <td className="py-2.5 pr-4 text-right font-mono text-xs text-zinc-300">
        {formatTokens(s.inputTokens)} / {formatTokens(s.outputTokens)} /{" "}
        {formatTokens(s.reasoningTokens)}
      </td>
      <td className="py-2.5 pr-4 text-right font-mono text-xs text-zinc-400">
        {formatTokens(s.cacheReadTokens)} / {formatTokens(s.cacheCreationTokens)}
      </td>
      <td className="py-2.5 pr-4 text-right text-zinc-400">
        {formatDuration(s.firstTimestamp, s.lastTimestamp)}
      </td>
      <td className="py-2.5 text-right text-zinc-400">{formatRelative(s.lastTimestamp)}</td>
    </tr>
  );
}

function sourceLabel(source: UsageSource): string {
  if (source === "claude") return "Claude";
  if (source === "codex") return "Codex";
  return "Copilot";
}

function emptySourceTotals(source: UsageSource): SourceUsage {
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

function combineDaily(rows: DailyUsage[]): DailyUsage[] {
  const byDate = new Map<string, DailyUsage>();
  for (const row of rows) {
    const current =
      byDate.get(row.date) ??
      ({
        ...row,
        source: "claude",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        sessions: 0,
      } satisfies DailyUsage);
    current.inputTokens += row.inputTokens;
    current.outputTokens += row.outputTokens;
    current.cacheReadTokens += row.cacheReadTokens;
    current.cacheCreationTokens += row.cacheCreationTokens;
    current.reasoningTokens += row.reasoningTokens;
    current.totalTokens += row.totalTokens;
    current.estimatedCostUsd += row.estimatedCostUsd;
    current.sessions += row.sessions;
    byDate.set(row.date, current);
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function StatCard({
  label,
  value,
  accent = false,
}: {
  label: string;
  value: string;
  accent?: boolean;
}) {
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900 p-4">
      <div className="text-xs text-zinc-500">{label}</div>
      <div
        className={`mt-1 text-2xl font-semibold ${accent ? "text-[#d97757]" : "text-zinc-100"}`}
      >
        {value}
      </div>
    </div>
  );
}

function Panel({
  title,
  children,
  actions,
  className = "",
}: {
  title: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={`rounded-xl border border-zinc-800 bg-zinc-900 p-5 ${className}`}>
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-sm font-medium text-zinc-300">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

const tooltipStyle: React.CSSProperties = {
  backgroundColor: "#18181b",
  border: "1px solid #3f3f46",
  borderRadius: 8,
  fontSize: 12,
};
