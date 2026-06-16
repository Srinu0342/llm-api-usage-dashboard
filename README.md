# Token Usage Dashboard

A local Next.js dashboard that hooks onto your Claude Code session files
(`~/.claude/projects/**/*.jsonl`) and Codex transcript files
(`~/.codex/sessions/**/*.jsonl`) plus GitHub Copilot session files
(`~/.copilot/session-state/**/events.jsonl`) and visualizes usage — tokens,
models, projects, harnesses, and individual sessions. Everything stays on your
laptop; nothing is uploaded anywhere.

## Run

```bash
npm install
npm run dev
```

Open http://localhost:3000/usage. The page auto-refreshes every 30 seconds, and the
server re-parses only session files whose mtime/size changed, so it stays fast
even with active sessions.

## What you get

- **Stat cards** — sessions, projects, total tokens, output tokens, cache reads, prompts sent
- **Daily stacked token chart** — input / output / cache read / cache write / reasoning per day
- **Tokens by model** (pie) and **tokens by project** (bars)
- **Sessions table** — first prompt/thread title, harness, project, models, token counts, duration, last activity; filterable by harness/project and sortable

## How it works

- `lib/claude-sessions.ts` streams each `.jsonl` session file line by line,
  parses Claude `message.usage` entries, Codex `token_count` events, and
  Copilot `session.shutdown` model metrics, then aggregates them into one
  report. Claude entries are deduped by `message.id` because one API response
  can span multiple lines.
- `app/api/usage/route.ts` serves the aggregated report; the dashboard polls it.

## Config

- `CLAUDE_PROJECTS_DIR` — override the session directory (defaults to `~/.claude/projects`).
- `CODEX_SESSIONS_DIR` — override Codex active sessions (defaults to `~/.codex/sessions`).
- `CODEX_ARCHIVED_SESSIONS_DIR` — override Codex archived sessions (defaults to `~/.codex/archived_sessions`).
- `CODEX_SESSION_INDEX` — override the Codex thread-title index (defaults to `~/.codex/session_index.jsonl`).
- `COPILOT_SESSION_STATE_DIR` — override Copilot sessions (defaults to `~/.copilot/session-state`).
