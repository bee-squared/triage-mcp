# TriageMCP

MCP server that lets an AI assistant triage outages for "Fernhill", a fictional SaaS company, plus a CLI agent and an eval suite that gates every change. Spec: `docs/specs/triage-mcp-prd.md`. All data is synthetic.

## Commands

- `pnpm check` - Biome format + lint with fixes
- `pnpm typecheck` - `tsc --noEmit`
- `pnpm test` - unit + integration tests (no API key needed, must stay under 30s)
- `pnpm dev` - run the stdio server with tsx (SCENARIO defaults to `checkout-latency`)
- `pnpm dev:http` - run the HTTP server on `127.0.0.1:3000` (`/mcp`, `/mcp/<scenario>`, `/health`; `PORT`, `ALLOWED_HOSTS`, `ALLOWED_ORIGINS`, `RATE_LIMIT_PER_MINUTE`)
- `pnpm smoke <url>` - post-deploy smoke check of a hosted endpoint: `/health`, MCP in both protocol eras, 40 tool calls at 10/s against the hosting NFRs (`--rps`, `--seconds`, `--help`; exit 0 pass, 1 fail, 2 bad args). Fits the 60/min limit; `VERCEL_AUTOMATION_BYPASS_SECRET` for protected previews
- `pnpm test:coverage` - tests with coverage, gated at 90% lines/statements/functions overall and for `src/domain` and `src/tools` (85% branches). CI doesn't run it yet: a maintainer must first add the workflow draft from PR #38 to `.github/workflows/ci.yml`
- `pnpm mcp-smoke` - list tools and call one on the built stdio server through the pinned Inspector CLI (run `pnpm build` first; `-- <server command>` to check another, e.g. `pnpm exec tsx src/transports/stdio.ts`); exit 0 pass, 1 fail, 2 bad args or no build
- `pnpm audit:deps` - `pnpm audit --audit-level high`; must stay clean on `main` (security NFR)
- `pnpm inspect` - open MCP Inspector (pinned 2.16.0, via `pnpm dlx`) against the stdio server
- `pnpm triage "<question>"` - run the CLI agent (`--model`, `--scenario`, `--help`; needs ANTHROPIC_API_KEY, costs money; traces go to `.traces/`)
- `pnpm eval` - run the eval suite and print the scorecard (`--filter`, `--model`, `--threshold`, `--max-cost`, `--help`; needs ANTHROPIC_API_KEY, costs money, capped at $0.10 per run; paused until PR 19, see Evals). Traces and `report.json` go to `.traces/eval/<run>/`
- `pnpm eval:ui` - run the eval suite in watch mode with Evalite's UI (`evalite watch`; costs money on every rerun, $0.10 cap per session; paused until PR 19)
- `pnpm eval:summary [report.json or run dir]` - Markdown summary (PR comment) and shields.io badge JSON from a run's `report.json`, newest run by default (`--markdown`, `--badge`, `--run-url`, `--help`; free, no API calls; exit 0 written, 1 can't write, 2 bad args). Meant for the proposed `evals` CI workflow, which isn't installed: a maintainer must first add the draft from PR #41 as `.github/workflows/evals.yml`

Before calling a task done: `pnpm check && pnpm typecheck && pnpm test`.

## Layout

- `fixtures/base/` - services, dependency edges, teams, on-call, incidents, runbooks (JSON)
- `fixtures/scenarios/` - per-scenario signals and deploys layered over base
- `src/domain/` - pure query functions over fixtures. No MCP imports here.
- `src/tools/` - one file per MCP tool; maps domain results to text + structured content. Files prefixed `_` (e.g. `_shared.ts`) are shared helpers, not tools.
- `src/resources/`, `src/prompts/` - runbook/catalog resources, `triage_outage` prompt
- `src/server.ts` - server factory shared by both transports
- `src/transports/stdio.ts`, `src/transports/http.ts` - entry points
- `src/transports/http-app.ts` - the Hono app both HTTP hosts serve; `middleware.ts` holds the rate limit and request log
- `src/index.ts` - the Vercel entry (Hono preset; keep its name and its `hono` import); `src/transports/vercel.ts` builds the app from env and adds Vercel's own hostnames to `ALLOWED_HOSTS`
- `scripts/` - `smoke.ts` (`pnpm smoke`) and `mcp-smoke.ts` (`pnpm mcp-smoke`), each with its logic in a `*-check.ts` file
- `src/agent/` - the agent loop, MCP bridge, system prompt, traces and pricing (shared by the CLI and evals; never fork it)
- `src/cli/` - the `pnpm triage` CLI (`triage-cli.ts` holds the logic, `triage.ts` is the entry point)
- `evals/` - cases with answer keys, scorers, `triage.eval.ts`, the `pnpm eval` runner (`run.ts`, `report.ts`, spend ledger), and `summary.ts` (`pnpm eval:summary`, entry `summary-main.ts`)
- `test/unit/`, `test/integration/`
- `README.md`, `EVALS.md` (eval design; `evals/README.md` is the reference), `docs/API.md` - `test/integration/docs.test.ts` fails when they miss a tool, input, scenario or scorer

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
- **Paid eval runs are paused until the final PR (PR 19)** (user decision, 2026-12-01). Until then, don't run `pnpm eval` or `pnpm eval:ui` and don't ask the user to; where the plan says "run with your approval", skip the run and say so. At PR 19, ask once, for a run capped at $0.10.
- The $0.10 cap (`MAX_COST_CEILING_USD` in `evals/env.ts`) is a ceiling: never raise it, or set `maxConcurrency` above 1 in `evalite.config.ts`, without the user's explicit approval. The planned revert, its cost risks and its impact are in the technical plan, "Eval spend cap and its revert".
- Once runs resume, never run `pnpm eval` without asking. Prefer `pnpm eval --filter <case>` while iterating.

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
