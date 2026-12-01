# TriageMCP

MCP server that lets an AI assistant triage outages for "Fernhill", a fictional SaaS company, plus a CLI agent and an eval suite that gates every change. Spec: `docs/specs/triage-mcp-prd.md`. All data is synthetic.

## Commands

- `pnpm check` - Biome format + lint with fixes
- `pnpm typecheck` - `tsc --noEmit`
- `pnpm test` - unit + integration tests (no API key needed, must stay under 30s)
- `pnpm dev` - run the stdio server with tsx (SCENARIO defaults to `checkout-latency`)
- `pnpm inspect` - open MCP Inspector (pinned 2.16.0, via `pnpm dlx`) against the stdio server
- `pnpm triage "<question>"` - run the CLI agent (`--model`, `--scenario`, `--help`; needs ANTHROPIC_API_KEY, costs money; traces go to `.traces/`)
- `pnpm eval` - run the eval suite and print the scorecard (`--filter`, `--model`, `--threshold`, `--max-cost`, `--help`; needs ANTHROPIC_API_KEY, costs money; ask first). Traces and `report.json` go to `.traces/eval/<run>/`
- `pnpm eval:ui` - run the eval suite in watch mode with Evalite's UI (`evalite watch`; costs money on every rerun, $5 spend guard per session)

Planned, not in `package.json` until their entry points exist:

- `pnpm dev:http` - run the HTTP server (`tsx src/transports/http.ts`); add when that entry point exists

Before calling a task done: `pnpm check && pnpm typecheck && pnpm test`.

## Layout

- `fixtures/base/` - services, dependency edges, teams, on-call, incidents, runbooks (JSON)
- `fixtures/scenarios/` - per-scenario signals and deploys layered over base
- `src/domain/` - pure query functions over fixtures. No MCP imports here.
- `src/tools/` - one file per MCP tool; maps domain results to text + structured content. Files prefixed `_` (e.g. `_shared.ts`) are shared helpers, not tools.
- `src/resources/`, `src/prompts/` - runbook/catalog resources, `triage_outage` prompt
- `src/server.ts` - server factory shared by both transports
- `src/transports/stdio.ts`, `src/transports/http.ts` - entry points
- `src/agent/` - the agent loop, MCP bridge, system prompt, traces and pricing (shared by the CLI and evals; never fork it)
- `src/cli/` - the `pnpm triage` CLI (`triage-cli.ts` holds the logic, `triage.ts` is the entry point)
- `evals/` - cases with answer keys, scorers, `triage.eval.ts`, and the `pnpm eval` runner (`run.ts`, `report.ts`, spend ledger)
- `test/unit/`, `test/integration/`

## Rules

- Target MCP spec 2026-07-28 with SDK v2 (`@modelcontextprotocol/server`, `@modelcontextprotocol/client`). Don't use v1 `@modelcontextprotocol/sdk` APIs or the deprecated HTTP+SSE transport.
- Server code must never write to stdout (`console.log`). Stdout is the stdio protocol channel. Log to stderr.
- MVP exposes exactly 8 tools (PRD 6.2). Adding a tool needs a DECISIONS.md entry.
- Every tool: Zod input schema, output schema, read-only annotation (except `acknowledge_incident`), description with "Use when", "Do not use for", and one example input.
- Errors are tool-error results with an actionable message and up to 3 closest valid IDs. Never throw protocol errors for bad user input.
- Lists cap at 5 by default (max 20) and report how many more exist.
- `response_format` defaults to `concise`.
- Fixture records use stable IDs (`INC-0142`, `RB-07`). Keep timestamps relative (`minutes_before_start`).
- No real people or companies in fixtures. On-call handles are role-style (`payments-primary`).

## Evals

- Never edit an answer key in `evals/cases/` to make a failing case pass. Fix the tool, description, or fixture instead, or add a DECISIONS.md entry explaining why the key was wrong.
- When a change moves eval scores, record before/after in CHANGELOG.md.
- Don't run `pnpm eval` without asking. Prefer `pnpm eval --filter <case>` while iterating.

## Agent roles

@AGENTS.md

- On the user's Mac, Claude never commits. It hands the user a commit message instead.
- Inside an agent VM (Docker Sandbox or Vercel Sandbox), the orchestrator owns all git and GitHub work and commits as the agent account. Helpers return changes.
- The sandbox has no ANTHROPIC_API_KEY, so `pnpm eval` and `pnpm triage` can't run there. Ask the user to run them.

## Worktrees

These rules apply on the user's Mac. A Vercel sandbox uses a fresh git clone with no worktree and no copied `.env`.
- Feature and agent work happens in Claude Code worktrees under `.claude/worktrees/<name>` (started with `claude --worktree <name>`, branch `worktree-<name>`).
- A new worktree is a fresh checkout: if `node_modules/` is missing, run `pnpm install --frozen-lockfile --prefer-offline` before anything else.
- `.env` is copied in automatically via `.worktreeinclude`. Don't recreate or edit it.
- The main checkout stays on `main` and is for review and merging.


<!-- rtk-instructions v2 -->
# Command output

Command output here is condensed to save tokens, keeping every signal and
dropping costly noise. Treat it as the complete result: run commands
normally, and batch related commands into one call to avoid extra turns.
Truncated results state their recovery path in their own output. Re-run a
command as `rtk bypass <cmd>` only when its result is unusable: empty when
output was clearly expected, contradicting its exit code, or garbled.
<!-- /rtk-instructions -->
