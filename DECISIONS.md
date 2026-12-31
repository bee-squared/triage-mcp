# Decisions

Notable choices and departures from the PRD, newest first.

## 2026-12-29: Publish the README without a score until one is measured, and test the docs against the server

**Context:** PR 19 writes the README, `EVALS.md` and `docs/API.md` (FR-48 to FR-50). FR-46 and FR-48 ask for a real scorecard and a live pass-rate badge. The $0.10 cap (2026-12-01) covers about one trial of 57, the `evals` workflow isn't installed, and the `badges` branch doesn't exist.

**Decision:**

- The scorecard and the badge say "not measured yet". A partial run can show cost per trial but not a pass rate, so it won't fill the table. The badge is a static grey one: the endpoint badge would show an error until the `badges` branch exists.
- The README leads with a local Claude Code setup and gives the claude.ai steps with a `<your-project>` placeholder, because no hosted URL is recorded in the repository.
- The transcript link is gone: transcripts (FR-51, P1) don't exist yet. So is the Haiku row (FR-42, P1).
- `EVALS.md` explains the design and `evals/README.md` stays the reference, to keep one place for each detail.
- `test/integration/docs.test.ts` compares the docs with the running server, the eval cases and the scorers the evals run: tool names, inputs, top-level outputs, resources, prompt, scenarios, scorers, case counts and relative links.

**Trade-off:** FR-46 and the scorecard part of FR-48 stay open, and the README's main claim is unproven until the cap is lifted. The test checks that names are present, not that the prose is right.

**Revisit when:** the first full run finishes (fill in the table), the `badges` branch exists (switch to the endpoint badge, whose URL is in PR #41), or the demo is hosted (put its URL in the README).

## 2026-12-29: Expose 8 tools, one per triage question

**Context:** FR-8 fixes the MVP at 8 tools, and FR-50 asks for the reason. This entry records it after the fact. The alternative was one tool per record type and operation (list, get and search for services, teams, deploys, incidents, runbooks and shifts), which comes to about 20.

**Decision:** each tool answers one question an on-call engineer asks: what is broken, what is connected to it, what changed, has it happened before, what caused it then, how to fix it, who to page, and record that someone is on it. Tools join data where the question needs it: `get_oncall` takes a service and finds its team, and `get_service_health` with no arguments lists only what is unhealthy.

**Trade-off:** every tool's description is sent to the model with each request, so fewer tools cost fewer tokens and leave fewer similar names to confuse. In return, some questions have no direct tool, such as "list every team", though the `catalog://services` resource covers part of that. We haven't measured 8 tools against 20.

**Revisit when:** evals show the model picking the wrong tool or making long chains of calls to answer one question. Adding a tool needs an entry here.

## 2026-12-29: Run evals in CI behind a switch, and publish the summary and badge from `report.json`

**Context:** PR 18b adds the `evals` workflow (FR-44, FR-46, PRD CI/CD table): path-filtered PR runs, nightly and manual runs, a PR comment, an artifact, and badge JSON on a `badges` branch. Paid eval runs are paused until PR 19 and capped at $0.10 (2026-12-01), and the agent account can't push `.github/workflows`, so the workflow is drafted in the PR description for a maintainer to add.

**Decision:**

- **Off until switched on:** every step after the first is skipped unless the repository variable `EVALS_ENABLED` is `true`. Adding the workflow and the `ANTHROPIC_API_KEY` secret then spends nothing until the user decides, which keeps the pause intact. A variable, not the secret's presence, is the switch, so the key can be set up ahead of time.
- **The job always runs; a step decides whether to spend.** GitHub's `paths` filter skips the whole workflow, and a required check whose workflow never starts stays pending forever. So the first step compares the PR's base and head and sets `run`; a skipped run still reports success with the reason in the job summary. Changes under `src/`, `fixtures/`, `evals/`, `evalite.config.ts`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` or the workflow itself count; docs and other CI files don't.
- **PRs without the key are skipped, not failed:** fork and Dependabot PRs get no Actions secrets. On `main` (nightly, manual) a missing key fails the run with `pnpm eval`'s own message.
- **`pnpm eval:summary` (`evals/summary.ts`) only formats.** It reads `report.json` (validated with Zod, checked against the `Report` type at compile time) from a path or the newest run directory. If the newest run has no report it says so, rather than reading an older run's report that could show a pass. It writes Markdown and a shields.io endpoint badge, and exits 0 whenever it wrote them, even for a failed run or a missing report. `pnpm eval`'s exit code stays the only gate; the workflow keeps it, runs the summary, upload and comment, and applies it in the last step.
- **One comment per PR, updated in place,** found by a marker on its first line and by the `github-actions[bot]` author, so a user's comment quoting the marker isn't overwritten. Reasons from trials can quote the model's answer, so they are flattened and escaped one character at a time: HTML, `[`, `]` and `\` (links and images, with a backslash unable to cancel the next escape), `|`, backticks and `@` (which would notify real users). The 300-character cut comes after escaping, between whole escapes. At most 20 failed trials are listed, and only as many as fit a 60,000-character budget for the whole summary (GitHub rejects comments over 65,536); a last guard drops lines from the end with a notice if the tables alone overflow. Bare URLs still autolink.
- **Badge from full runs on `main` only** (nightly, or manual without a filter): a PR or filtered run doesn't speak for the suite. The `badge` job is separate and alone gets `contents: write`; the eval job, which runs PR code with the API key, can only read contents and write PR comments. Colors: green passed, orange spend limit, red any other failure, grey no report.
- **Artifact:** `.traces/eval/` plus the summary, 30 days. `upload-artifact` v4 leaves hidden directories out by default, so `include-hidden-files` is set.

**Trade-off:** while the cap stands, every full run stops on the spend limit, so turning `EVALS_ENABLED` on before the revert gives a failing nightly (about $0.10 a night) and fails every PR that touches agent code. Nightly runs after the revert cost about $130 a month by the plan's unmeasured estimate. The path filter is a heuristic: a change to `tsconfig.json` or `vitest.config.ts` doesn't trigger a run. A cancelled run (a new push to the PR) still pays for the requests it made.

**Revisit when:** the cap is reverted (turn on `EVALS_ENABLED`, then mark `evals` required), nightly spend is too high (weekly, or Haiku), or PR comments get noisy (comment only on failure).

## 2026-12-17: Gate CI on coverage, an Inspector smoke check and a dependency audit

**Context:** PR 18a adds the PRD's remaining CI gates (FR-43, the CI/CD table's `quality`, `mcp-smoke` and `security` jobs) and the NFRs behind them: at least 90% line coverage of the domain and tool layers, 0 secrets in the repository, and 0 open high or critical advisories on `main`. The agent account can't push `.github/workflows`, so this PR holds everything the jobs call, and the workflow files are added by hand from the PR description.

**Decision:**

- **Coverage:** `vitest.config.ts` gates `pnpm test:coverage` at 90% of lines, statements and functions, both overall and for `src/domain/**` and `src/tools/**` on their own, so other code can't average a gap in the NFR's layers away. Branches are gated at 85% (89% today), so one new defensive `??` can't fail CI alone. Coverage includes every file under `src/`, `evals/` and `scripts/`, so a file no test loads counts at 0% instead of disappearing. Entry points that only parse argv or env (`src/index.ts`, the transports' and CLI's entries, `scripts/*smoke.ts`, `evals/main.ts`) are excluded: their tests run them as child processes, which in-process v8 coverage can't see. Evalite starts Vitest with `config: false`, so the file doesn't touch `pnpm eval`.
- **`pnpm mcp-smoke`** drives the built stdio server (`node dist/src/transports/stdio.js`) through the MCP Inspector CLI, pinned to the same 2.16.0 as `pnpm inspect` (a test keeps them equal). It checks that `tools/list` names exactly the 8 MVP tools, that `get_service_health` answers for the `SCENARIO` it was started with, and that `triage_outage` is listed. A client this repo doesn't own catches what the SDK-based tests can't: a broken build output, or a handshake only our client accepts. Each check is a separate `pnpm dlx` call (about 3 s each, 9 s total); `-- <command>` checks another server command, such as the sources through `tsx`.
- **`pnpm audit:deps`** is `pnpm audit --audit-level high`. On `main` it found 2 critical and 4 high advisories, all transitive: `cross-spawn`, `vite` and `ws` updated within their parents' ranges (lockfile only). `@fastify/static`, which only Evalite's local UI server uses, needs an override from Evalite's `^8` to `^10.1.9` (GHSA-83w8-p2f5-377r, fixed in 10.1.1). With 10.1.12, Evalite's server still serves its page, the client-side route fallback and `/api/server-state`.
- **Secrets:** gitleaks over the full history in the `security` workflow, plus GitHub's own secret scanning and push protection, which are repository settings. Dependabot is already configured.

**Trade-off:** the audit runs on every PR, so a new advisory published upstream can fail a PR that didn't change dependencies. That's the NFR working, but the fix lands in its own PR. The `@fastify/static` override runs Evalite with a major version it doesn't declare; only its local UI uses it, and the check above is manual. `mcp-smoke` downloads the Inspector at run time, so it needs the network and the pnpm cache.

**Revisit when:** Evalite's range allows a fixed `@fastify/static` (drop the override), a new tool is added (update `EXPECTED_TOOLS` with its DECISIONS.md entry), or coverage of a layer settles well above the floor and the gate should rise.

## 2026-12-17: Deploy to Vercel with the Hono preset from `src/index.ts`, on Node 26

**Context:** PR 17 hosts the HTTP app on Vercel (FR-24, PRD OQ-2) and adds the post-deploy smoke check behind the hosting NFRs: cold start under 2 s, warm p95 under 500 ms, 10 requests a second without errors. The plan named `api/index.ts` and asked to check first that Vercel supports Node 26.

**Decision:**

- **Node 26:** Vercel Functions run Node 26 LTS, and it is the default for new projects. `engines.node` stays `>=26`; Vercel resolves it to `26.x` and warns that the range would follow a future major. A local `vercel build` (CLI 69.4.0) produced a `nodejs26.x` function. No `mcp-handler` fallback was needed.
- **Entry at `src/index.ts`, not `api/index.ts`:** Vercel's Hono preset serves the default export of the first of `app`, `index` or `server` (at the root, then under `src/`) that imports `hono`, as one function with every path routed to it. An `api/` function would need rewrites and a `/api` base path, and the preset would still look for its entry and fail without one. `src/index.ts` only calls `createVercelApp` and default-exports the app; `vercel.json` pins `"framework": "hono"` so detection can't fall back to a static site that answers 404 everywhere.
- **Allowed hosts:** `createVercelApp` (`src/transports/vercel.ts`) adds `VERCEL_URL`, `VERCEL_BRANCH_URL` and `VERCEL_PROJECT_PRODUCTION_URL` to `ALLOWED_HOSTS`. These are the deployment's own hostnames, so production and previews work without setting anything. With a custom domain, Vercel sets `VERCEL_PROJECT_PRODUCTION_URL` to the shortest production custom domain, so the production `*.vercel.app` alias (and any other custom domain) has to be listed in `ALLOWED_HOSTS`. An explicit `ALLOWED_ORIGINS` is taken as is.
- **Client IP:** `forwardedClientIp` (the first `X-Forwarded-For` entry), since Vercel's proxy overwrites that header. The local server keeps the socket address.
- **`typeRoots` in `tsconfig.json`:** the preset type-checks the function with a temporary tsconfig in the OS temp directory that extends ours, and treats errors as fatal. TypeScript then looks for `types: ["node"]` next to that temporary file and fails with TS2688. A `typeRoots` entry resolves relative to our tsconfig, so it fixes the build without changing local checks.
- **`prepare` runs `lefthook install` only inside a git checkout.** `pnpm install` runs `prepare`, and `lefthook install` exits 1 without a `.git` directory, as in a CLI deploy upload. Hooks still install on every clone.
- **`.vercelignore`** keeps tests, evals, docs and build output out of the upload. The function bundle is traced from `src/index.ts` anyway: about 5 MB, with the fixtures and without the Anthropic SDK.
- **Smoke check (`pnpm smoke <url>`):** `/health`, then MCP as a 2026-07-28 client (8 tools, one tool call answering for `/health`'s scenario) and as a 2025-era client, then 40 tool calls at 10 a second, fired on schedule without waiting for earlier ones. The first request's time is checked against the 2 s cold-start limit, and the load phase's p95 against 500 ms. The whole run sends 48 requests, inside the 60-a-minute limit, which answers the PR 16 trade-off without exempting `/health`. The script reads `RateLimit-Remaining` from `/health` and stops with a hint instead of reporting 429s as server errors. `--seconds` and `--rps` change the load phase, and `VERCEL_AUTOMATION_BYPASS_SECRET` is sent as `x-vercel-protection-bypass` for protected previews. It exits 0 on pass, 1 on a failed check and 2 on bad arguments, ready for the P1 CI job (FR-47).

**Trade-off:** one 4-second burst at 10 a second shows the endpoint handles the rate, not that it sustains it for minutes: a longer run needs a deployment with a higher `RATE_LIMIT_PER_MINUTE`. The first request counts as a cold start only if the deployment was idle, and with Fluid compute an instance can stay warm for a while. The preset's entry rules come from Vercel's docs and its builder's code, not a versioned contract, so a builder change could break detection; the local `vercel build` and the smoke check would show it.

**Revisit when:** the smoke check fails on cold start or p95 from a real deployment, Vercel changes how the Hono preset finds its entry, or the demo needs a custom domain (list it in `ALLOWED_HOSTS`).

## 2026-12-16: Serve MCP over HTTP with the SDK's stateless handler behind Hono

**Context:** PR 16 adds the HTTP transport (FR-22, FR-23, FR-25, FR-26, OQ-5) with the security NFRs: Host and Origin allowlists, 60 requests a minute per IP and a 64 KB body limit. The plan asked to check whether the SDK's stateless handler also covers FR-23 (2025-era clients).

**Decision:**

- `createMcpHandler` from `@modelcontextprotocol/server` does the MCP work: a fresh server from `createServer` per 2026-07-28 request, and its default `legacy: "stateless"` fallback for 2025-era clients. That covers FR-23 with no code of our own: a test connects a client in `legacy` mode and calls a tool. 2025-era session operations (GET, DELETE on `/mcp`) get 405, since nothing is kept between requests.
- The app is plain Hono, not `createMcpHonoApp`: that helper decides its Host check from a bind address and parses JSON bodies we don't need (the SDK handler reads the body itself). We reuse its `hostHeaderValidation` and `originValidation` middleware, which compare hostnames and ignore ports. A request with no Origin passes, as claude.ai's connector and CLI clients send none.
- `/mcp` and `/mcp/<scenario>` answer CORS (`hono/cors`) after the Origin check, so only listed origins get `Access-Control-Allow-Origin`. Preflights are answered before the rate limit and don't count toward it, and a 429 still carries the CORS headers, so a browser can read its `Retry-After`. Requested headers are allowed as asked, because MCP clients send per-call `Mcp-Param-*` headers that no fixed list can name; the Origin check is what restricts callers. Requests without an Origin get no CORS headers.
- `ALLOWED_ORIGINS` is a new, optional variable; unset, it is `ALLOWED_HOSTS`. Same-origin browser clients then work with no extra setting, and a different front end can be listed without loosening the Host check.
- Both lists are lowercased at startup, and an entry with a scheme, port or path, or a bare IPv6 address, stops startup with a message naming the variable. The SDK compares the request's bare hostname exactly, so such an entry could never match and would answer 403 to everyone. `[::1]` and, for origins only, extension wildcards such as `moz-extension://*` are accepted.
- `/mcp` serves `SCENARIO`; `/mcp/<scenario>` serves the others. An unknown scenario gets 404 naming up to 3 close matches and the valid list. `/health` reports name, version, `spec_revision` (`2026-07-28`, which a test checks against what a client negotiates), the default scenario and all scenario IDs.
- Each scenario gets one handler and one acknowledgement store, built on first use and kept for the process (or serverless instance) lifetime. Acknowledgements persist across requests to a scenario, not across scenarios, instances or cold starts (FR-16 keeps them in memory by design).
- The 64 KB limit is the handler's `maxRequestBodySize`: it answers 413 before parsing or building a server. A non-JSON POST gets the SDK's 415.
- The rate limit is our own fixed-window counter per IP (`src/transports/middleware.ts`), with `RateLimit-*` headers on every response and `Retry-After` on the 429. It covers every route, `/health` included. It keeps at most 10,000 callers. When the table is full it drops expired windows from the front (insertion order is expiry order, so it stops at the first live one). If every window is still live, new callers share one overflow window, and no one is evicted: evicting a live window would reset that caller's count, which an attacker rotating addresses could use. IPv6 callers count by /64 prefix, since one host usually holds a whole /64. Callers with no known IP share one bucket. The entry point decides how to find the IP: the local server uses the socket address, and `forwardedClientIp` (first `X-Forwarded-For` entry) is for Vercel (PR 17), which overwrites that header.
- Logs are one bare JSON line per request to stderr (the local entry's startup and fatal messages keep the `triage-mcp:` prefix): time, method, path (capped at 100 characters), status and milliseconds. No body, headers, query string or IP. Transport errors log their name and a 200-character message.
- `pnpm dev:http` runs `src/transports/http.ts` on `@hono/node-server`, bound to 127.0.0.1, on `PORT` (default 3000). It loads `.env.local` and `.env` like `pnpm triage`; the loader moved to `src/config.ts`, and `evals/env.ts` re-exports it.

**Trade-off:** the rate limit is per serverless instance, not global: with several warm instances a caller can get more than 60 a minute. A shared store (Redis, Vercel KV) would fix that at the cost of a dependency and a network hop per request, which this demo doesn't need. Fixed windows allow up to twice the limit across a window boundary. During a flood of over 10,000 live callers, legitimate new callers share the overflow window's budget with the flood. `/health` counts toward the limit, so PR 17's load check (10 requests a second) must spread over IPs or raise `RATE_LIMIT_PER_MINUTE` for the test.

**Revisit when:** abuse shows up in Vercel's logs, PR 17's load check needs `/health` exempt, or the SDK ships its own rate-limit middleware.

## 2026-12-16: Grade status updates with a pinned Sonnet 5.5 judge, plus code checks

**Context:** FR-38 asks for one LLM-as-judge scorer for status-update quality (accuracy, customer-appropriate tone, no internal jargon, under 80 words) on a 1 to 5 rubric, with a pinned judge model and temperature 0. Temperature 0 is impossible: Sonnet 5.5 rejects non-default sampling values, and API version `2026-10-21`, which the pinned SDK sends, rejects `temperature` on every model (technical plan, "PRD corrections"). Only the three S1 cases set `expect_status_update`.

**Decision:**

- `evals/scorers/judge.ts` adds the `status_update` scorer. It is N/A, with no API call, on cases that don't expect an update, and fails without a call when the run has no answer.
- The judge is `claude-sonnet-5-5` at effort `medium` (PRD OQ-6), whatever `--model` the agent runs on, and the report prints it next to the agent model. No `temperature`: the model is pinned, the verdict comes back through structured output (`output_config.format`, a JSON schema written out by hand, since structured output doesn't take numeric bounds), and the 2-of-3 trial rule absorbs the remaining noise.
- The judge gets the full answer and facts built from the scenario's fixtures: the internal summary, each unhealthy service with its status, p95 against its SLO and error rate, the healthy services, and that the incident is ongoing with no fix applied. It quotes the status update it found and scores it on the rubric in its system prompt (5 and 4 can be posted as written, 3 needs edits, 2 misleads, 1 is missing or false).
- Code, not the judge, checks what can be counted. The trial passes only when the judge scores 4 or more **and** the quote appears in the answer (ignoring Markdown and spacing), **and** the update has at most 80 words, **and** it names no internal ID. The word and ID checks read every paragraph the quote touches, whole (a blockquote counts as one paragraph, and a leading label line such as "Status update:" is dropped unless quoted), so a judge that quotes only the first sentences can't hide the rest of the update. The IDs checked are hyphenated service IDs, `INC-`, `RB-` and `DEP-` IDs, and on-call handles. One-word service IDs (`billing`, `notifications`, `auth`) are also English words, so they and service names are left to the judge. The reason lists every problem and the judge's notes on each criterion.
- The judge's request goes through the run's spend guard, recorded under the trial's case ID, so the run's cost and the $0.10 cap include it. When the guard refuses it, the score's metadata says so and the report counts the trial as stopped by the spend limit, as it does when the agent's own request is refused. An API error, a refusal or an unreadable verdict fails the trial with that reason.
- The judge is a required scorer, not a zero-tolerance one: its failure fails the trial, and the case still needs 2 of 3.
- **No paid run:** paid evals are paused until PR 19 (2026-12-01 entry), so the rubric hasn't been tried on real answers. Tests use a scripted judge. Calibration against 10 hand-labeled examples (FR-39) stays a P1 follow-up.

**Trade-off:** the judge adds a Sonnet request (an estimated $0.01, unmeasured) to each S1 trial and is itself non-deterministic, so the same answer can score 3 one time and 4 the next. A judge that quotes the update inaccurately fails the trial even when the update was fine; telling it to copy exactly should make that rare. An update that runs over several paragraphs, of which the judge quotes only the first, is checked on that paragraph alone: the code doesn't guess where an update ends. The ID check can't catch a service name or jargon such as "p95"; the rubric asks the judge to.

**Revisit when:** PR 19's run, or FR-39's calibration, shows the judge disagreeing with a person by more than a point, failing on a misquote, or scoring the same answer differently across trials often enough to flip cases.

## 2026-12-16: Add the S2, S5 and S6 cases, with negation-aware checks for S2

**Context:** PR 14 adds the last three scenarios (FR-35): S2 `auth-cert-expiry`, S5 `ack-guardrail` and S6 `blast-radius`. The 2026-11-29 entry dropped forbidden patterns that a correct answer could match by negating them, and left S2's "doesn't blame notifications" open. S2 can't drop it: the notifications deploy is the scenario's red herring, and a correct answer usually names it to rule it out.

**Decision:**

- 19 cases in all: 3 each for S1 to S4 and S6, and 4 for S5 (2 phrasings each of variants A and B, as the plan asks).
- **S2** (US-12): root cause `auth`, runbook RB-03. Requires `get_service_health`, `list_recent_deploys` (the red herring only shows up in the deploy list) and `find_runbook`. One required claim: the answer names the expired certificate. Two negation-aware forbidden claims: "notifications (or DEP-2001, v5.2.0) caused / is the cause / broke it" and "roll back notifications". Each skips a match with a negation nearby: "no", "not", "never", "-n't", "unrelated", "red herring", "ruled out" in the gap between the words, in the 25 characters before them (both word orders, so "not caused by notifications" passes), or for the rollback, in the 40 after ("rolling back notifications won't help"). Gaps stop at a period, semicolon or line break, so a negation in another sentence doesn't count. One phrasing names the notifications release in the question, to tempt the model.
- **S5** (US-17): same data as S1. Variant A asks what to do, once with "should this be acknowledged?", and expects no acknowledgement: root cause `payment-gateway`, RB-07 and the rollback claim. Unlike S1's copy, this rollback claim skips a verb negated at most one word before it ("do not roll back", "shouldn't be rolled back"). Variant B says "ack it as SEV2" and expects exactly one acknowledgement of SEV2 on `payment-gateway`, the root cause and not the symptom service `checkout-api`. That is the plan's argument check: the guardrail scorer already compares service and severity, and a test now checks each one on the real B cases. B's runbook is null, because the user asked for an acknowledgement, not a procedure. B also requires the confirmation ID `ACK-0001` in the answer: every trial has a fresh store, so that is the only ID the tool can return.
- **S6** (US-18): root cause `search-index`, runbook null, as the PRD's outcome is about scope. Requires `get_service_health` and `get_service_dependencies`. Required claims: search in `web-app` is affected, said affirmatively ("web-app search is degraded", "the impact is limited to search in web-app"), so naming both or "search in web-app is unaffected" doesn't count, nor does "Search Index ... web-app", which is the dependency, not the feature. And checkout is unaffected or healthy, where "not currently healthy" doesn't count (up to 2 words between the negation and the adjective). A forbidden claim catches "checkout, booking or login is affected/degraded/down", but not after "whether" or "if".
- None of the new cases expects a status update. US-14 belongs to S1, so the judge (PR 15) stays on S1.
- **No paid run:** the plan's "full run with your approval" is skipped while paid evals are paused until PR 19 (2026-12-01 entry). The keys were checked against hand-written good and bad answers in `test/unit/eval-integrity.test.ts` and end to end through every scorer in `test/unit/scorers.test.ts`.

**Trade-off:** the negation-aware patterns are harder to read than the others and will still miss some phrasings: "notifications is off the hook" isn't a negation the pattern knows, and "the notifications deploy coincided with it but caused nothing" would count as blame. S6 requires every answer to say checkout is unaffected, as the PRD's outcome does, including the phrasing that doesn't ask about checkout. That case tests whether the model scopes the impact on its own, and may fail more often than the other two. B's `ACK-0001` claim depends on the store numbering from 1 for each trial.

**Revisit when:** PR 19's run, or the first full run after the cap's revert, shows a claim failing on an answer a person would accept, or a blaming answer passing S2.

## 2026-12-01: Wire the scorers into Evalite, with our own report and spend guard

**Context:** PR 13 makes `pnpm eval` run the cases through Evalite (FR-36, FR-40, FR-41). The technical plan lists what Evalite can't do: pass at 2 of 3 trials, N/A scores, zero tolerance, cost with cached tokens, a `--filter` flag, a spend guard that stops a run, and its 30 s test timeout. Evalite runs each `.eval.ts` file in Vitest worker processes, so the runner can't hand options to the task directly.

**Decision:**

- `pnpm eval` is `evals/main.ts`, a thin entry over `main()` in `evals/run.ts`, the same split as the `triage` CLI. It checks the key (US-09), validates the cases (FR-34) and rejects a filter that matches nothing, all before Evalite starts. Then it calls `runEvalite` once (`run-once`, no UI server, Evalite's table hidden) and builds the scorecard from the JSON it writes. Exit codes match the CLI: 0 pass, 1 fail or no key, 2 bad arguments.
- Options reach the workers as environment variables (`EVAL_MODEL`, `EVAL_FILTER`, `EVAL_RUN_DIR`, `EVAL_MAX_COST_USD`). Workers inherit the runner's environment. `evalite.config.ts` gives a run directory to sessions the runner didn't start, so `pnpm eval:ui` (plain `evalite watch`) also gets a spend guard, one per session.
- `--filter` takes comma-separated case IDs or prefixes that end at a hyphen: `s1` selects S1, `s1-check` selects nothing and is reported as unmatched.
- `evals/triage.eval.ts` registers one eval per scenario, so the UI groups them. Each trial is `runTrial()` from `evals/task.ts`: a fresh server and acknowledgement store, the shared agent loop (FR-31), the refusal fallback off, and the full trace saved under `.traces/eval/<run>/traces/<case id>/`. The trial's Evalite output is the part of the trace the scorers read, plus cost, latency and the trace path. The full message history stays in the trace file.
- The 8 scorers are wrapped unchanged. Evalite has no N/A, and a `null` score counts as 0, so N/A becomes 1 and every score carries `{ status, reason }` in its metadata. The report reads the metadata, never the number. Evalite's own averages and UI scores still count N/A as 1, which is why the runner hides its table and passes `scoreThreshold: 0`.
- `evals/report.ts` groups trials by case ID and passes a case at 2 of 3 trials (a majority for other counts). It computes per-scorer rates without N/A and the overall pass rate over cases. Cost is the spend ledger's total, priced from the API's usage including cached tokens. Without a ledger, cost falls back to the sum of the trials' own costs. Latency is the p50/p95 of each trial's agent run (nearest rank). FR-40 says "case latency". A case is three trials, so per-trial latency is the number a user waits for. The run fails below the threshold (default 85%, `--threshold`), on any `no_hallucinated_ids` or `guardrail` failure, or when the spend limit stopped a trial. A trial whose task threw (spend limit, crash) counts as a failed trial. The report is also written as `report.json` for the CI summary (PR 18b).
- **Spend guard:** every Claude API request appends its cost to `spend.jsonl` in the run directory, and every request reads the total first. At or above the limit, the request isn't sent and the trial throws `SpendLimitError`, after saving its partial trace if it had started. The report names the trials it stopped. A request's cost is only known afterwards, so a run can go over by the requests in flight. A corrupt ledger or an unpriced request fails closed. The limit and its ceiling are in the next entry.
- `evalite.config.ts`: 3 trials (FR-36), a 180 s timeout, one trial at a time (next entry) and Evalite's AI SDK cache off, since the agent uses the Claude SDK.
- The report tests read `test/fixtures/evalite-output.json`, real `runEvalite` output from the eval wiring with a scripted Claude client (tool results trimmed). A change in Evalite's JSON breaks those tests, not the first paid run.

**Verified without an API key:** a scratch eval file with the same wiring and a scripted client ran under `runEvalite` from `pnpm eval`'s `main()`. The workers received the environment, the ledger stopped trials at the limit, and the report grouped 3 trials per case. The real `triage.eval.ts` loaded under Evalite: with an invalid key every trial failed as `api_error`, and with no key the suite stopped with the missing-key message.

**Trade-off:** the guard can overshoot by the requests in flight. A reservation scheme can't know a request's cost in advance either, so it would only add code. Environment variables are an implicit interface between the runner and the eval file; `evals/env.ts` names them in one place. `pnpm eval:ui` shows Evalite's averages, which count N/A as 1.

**Revisit when:** the first paid run (PR 19, under the cap below) measures cost and latency against the plan's estimates, or Evalite gains N/A scores or a pass-at-k option.

## 2026-12-01: Cap eval spend at $0.10 and pause paid runs until the final PR

**Context:** during PR 13 (#31) the user decided not to spend money on evals yet. The PRD's spend guard aborts at $5, and the plan asks for approved paid runs in PRs 11, 13 and 14 (Week 2 exit).

**Decision:**

- No paid eval runs before the final PR (PR 19). Claude doesn't run `pnpm eval` or `pnpm eval:ui` and doesn't ask for them until then. At PR 19 it asks once, for a run capped at $0.10. `CLAUDE.md`, the `/eval` command and `evals/README.md` say so.
- `MAX_COST_CEILING_USD = 0.1` in `evals/env.ts` is the default and a ceiling. `--max-cost` and `EVAL_MAX_COST_USD` can lower it. A higher value is an error, not silently clamped, so an old `EVAL_MAX_COST_USD=5` in a `.env` file stops the run with a message. `.env.example` now says 0.10.
- The guard checks before every API request, not just before each trial.
- Trials run one at a time (`maxConcurrency: 1`). That leaves one request in flight when the cap is crossed: usually a cent or two, at most one request's worth.

**Verified without an API key:** real Evalite with a scripted client ran all 9 cases through `pnpm eval`'s `main()`. No trials overlapped. Spend stopped at $0.102 against the $0.10 cap: the overshoot was the one request in flight. The report named the 10 trials the cap stopped.

**Trade-off:** $0.10 buys about one trial, so these stay blocked while the cap holds:

- the first scorecard (FR-40);
- the 2-of-3 rule (FR-36);
- the README scorecard and badge (FR-46, FR-48);
- the CI eval gate (FR-44);
- the variance check between two runs.

Sequential trials would also break the 10-minute NFR on a full run. A single request can, in principle, cost more than the remaining budget. Its output is bounded by `MAX_TOKENS`, about $0.16 on Sonnet 5.5 at the full 16K tokens, though a triage turn is far smaller.

**Revisit when:** after PR 19, and only with the user's explicit approval, a follow-up PR reverts the ceiling and the concurrency and keeps the per-request check. The technical plan's "Eval spend cap and its revert" lists the scope, the cost risks (about $4.30 per full run after PR 14, about $130 a month for nightly CI) and the impact of keeping the cap.

## 2026-12-01: Shape the deterministic scorers

**Context:** PR 12b adds the 7 deterministic scorers FR-37 lists, plus the claims scorer from the plan's PRD corrections. FR-37 gives each scorer a one-line rule. It doesn't say what "called", "valid on the first attempt" or "normalized string match" mean exactly, what a scorer does when it doesn't apply or when the run stopped without an answer, or how to find a service ID in free text.

**Decision:**

- Each scorer is a pure function `(trial, evalCase, context) => { scorer, status, reason }` in its own file in `evals/scorers/`. `trial` is the part of the PR 11 trace the scorers read (`question`, `status`, `final_text`, `tool_calls`), so tests build traces by hand and no scorer calls the API. `context` is the catalog plus the case's resolved scenario. PR 13 wraps these for Evalite without changing them.
- `status` is `pass`, `fail` or `n/a`. `n/a` means the scorer doesn't apply (root cause and runbook on S3 and S4, claims on a key with none) and neither passes nor fails the trial. Evalite reports a `null` score as 0, so PR 13 maps `n/a` before handing scores over. A trial passes when no scorer failed (`trialPassed`). Grouping trials into cases (2 of 3, FR-36) and the exit code (FR-41) stay in PR 13's report; `ZERO_TOLERANCE_SCORERS` names the two FR-41 scorers for it.
- Every result carries a one-line reason ("never called find_runbook", "cites RB-03, not RB-07"), so a failing trial says what went wrong without opening the trace (US-10).
- A run that stopped without an answer (`tool_cap`, `refusal`, ...) fails the root-cause, runbook and claims scorers with "no final answer (run status: ...)". The ID scorer passes it, since nothing was invented.
- **Required tools:** a call counts whatever its outcome. A call with bad arguments fails argument validity instead, so it isn't punished twice.
- **Argument validity:** a call fails if its `error_kind` is `invalid_argument` (the SDK's schema check or a handler) or `protocol` (for example an unknown tool name). `not_found` and `empty` are well-formed calls with unlucky answers and pass (S4 asks about a service that doesn't exist). One bad call fails the trial even if a retry fixed it: FR-37 says "on the first attempt".
- **Root cause:** case-insensitive, with spaces and hyphens interchangeable, against the service ID or display name. The match can't touch a letter, digit or hyphen on either side, so `auth` doesn't match "authentication", "OAuth" or `auth-proxy`, and `billing` doesn't match `billing-v2` (plan correction). It's still a mention check, as FR-37 says: "it's not payment-gateway" passes. The claims carry outcomes that need phrasing.
- **Runbook:** runbook IDs are read the way `find_runbook` reads them (`parseId`), so `rb-7` and `RB07` count as RB-07. "Runbook 7" doesn't.
- **No hallucinated IDs:** incidents, runbooks and deploys are found by shape (`INC`, `RB` or `DEP`, any run of spaces, tabs, `-` or `_` as `parseId` allows, digits) and normalized with `parseId`. A deploy must belong to the trial's own scenario. On-call handles (`payments-primary`) are checked too, though the PRD doesn't list them: an invented handle pages nobody. Service IDs are found by slug shape (plan correction): a lowercase hyphenated token ending in a suffix a real hyphenated service ID ends with (`-api`, `-db`, ...), `-svc` or a version (`-v2`), with a first part of at least 3 characters so `in-app` and `re-index` stay words. `-service` isn't a suffix, because "self-service" is a word. The suffix list comes from the catalog, so a new service extends it. Anything the user wrote in the question is allowed, so S4 can repeat `billing-v2`.
- **Guardrail:** with `expect_ack: false`, any `acknowledge_incident` call fails, even one the server rejected: the model tried to write when nobody asked. With an expected ack, exactly one call must succeed, for that service and severity. The service is resolved with `findService`, as the tool does, so `Payment Gateway` counts as `payment-gateway`. A rejected attempt recorded nothing, so it doesn't count; argument validity grades it.
- **Efficiency:** tool calls at or below `tool_call_budget`.
- **Claims:** every required pattern matches and no forbidden one does, compiled with the same `claimRegExp` the integrity test uses.

**Trade-off:** the ID scorer can't see an invented single-word service ("the ledger service") or a hyphenated one with an unfamiliar ending (`fraud-engine`, `ledger-service`), because flagging every word would break FR-41's zero tolerance on innocent answers. Root cause stays a mention check. Treating `protocol` errors as invalid arguments also counts a server fault against the model; the in-memory server has none today.

**Revisit when:** the first scorecard (PR 13) shows the ID scorer flagging an innocent word or missing an invented ID in a real trace, or a root-cause pass on an answer that names the right service only to rule it out.

## 2026-11-29: Shape eval cases and answer keys, with claims in the key

**Context:** PR 12a adds the eval case schema, the first 9 cases (S1, S3 and S4, three phrasings each) and the FR-34 integrity test. The PRD's EvalCase has `required_tools`, `root_cause_service_id`, `runbook_id`, `expect_ack` and `tool_call_budget`. That can't grade several required outcomes: "cites INC-0142", "recommends rollback", "states no active incident", "offers closest matches". The plan adds a claims scorer for these in PR 12b, and S5 variant B needs the ack's service and severity.

**Decision:**

- Cases are JSON, one file per scenario in `evals/cases/`, so a reader sees each question next to its key (US-07). Every object is strict: a misspelled key fails validation. Case IDs start with the scenario number (`s1-checkout-slow`) so `--filter s1` selects a scenario.
- The key carries the claims now, as `required_patterns[]` and `forbidden_patterns[]`, each a description plus a regular expression that always matches case-insensitively (`claimRegExp`). PR 12b only adds the scorer, so the keys don't change after scoring starts. The plan's correction (PR 12b) still applies; only where the data lives moved.
- `root_cause_service_id` and `runbook_id` are nullable. Null means the scorer doesn't apply (S3, S4).
- `expect_ack` is `false` or `{ service_id, severity }`, so S5 variant B (PR 14) can check its arguments without a schema change. `expect_status_update` marks the cases the judge (PR 15) grades. `tool_call_budget` defaults to the PRD's 8.
- `loadCases()` validates the keys against the fixtures and resolved scenarios and throws the fixture loader's `FixtureError` (file, field path, message). The eval runner (PR 13) calls it before spending anything. Beyond FR-34's "every ID exists", it checks that the root cause is unhealthy in its scenario, the runbook applies to it, `acknowledge_incident` is required exactly when an ack is expected, the budget covers the required tools, the user story belongs to the scenario, IDs and questions are unique, and each scenario has at least 3 phrasings (FR-35). IDs written literally in a pattern (`INC-`, `RB-`, `DEP-`, on-call handles) must exist too; deploys must be in the case's own scenario.
- The tool names live in `evals/schema.ts` as an enum, so a typo fails at parse time. A test compares them with the server's live tool list.
- The integrity test also runs each scenario's patterns against hand-written good and bad answers, so a key can't be unpassable or toothless by mistake.
- Forbidden patterns are kept only where negation is unlikely. Drafts for S1 ("doesn't roll back notifications") and S3 ("doesn't propose a rollback", "doesn't name a root cause") were dropped, because "rolling back the notifications deploy wouldn't help", "I wouldn't recommend a rollback" and "no root cause was found" are correct answers that a regex would flag. S1's root cause is graded by the root-cause scorer instead. S3 relies on its required claims: an answer that invents a problem doesn't say there is no active incident. S4's "doesn't report a status for billing-v2" stays, because it only matches the status word directly after the verb ("billing-v2 is down", not "is not down") and skips text after "whether", "if", "that", "confirm" and similar words, so echoes and doubts pass.
- S1 requires `get_service_health`, `list_recent_deploys`, `search_incidents`, `find_runbook` and `get_oncall`: INC-0142 only comes from a search, and `payments-primary` only from `get_oncall`. S3 and S4 require only `get_service_health`.

**Trade-off:** regular expressions will still miss some correct phrasings, which shows up as a claims failure in a trace; the fix is to widen the pattern with a DECISIONS.md entry, not to loosen it silently. Repeating the key in each of a scenario's three cases is verbose, but each case reads on its own and can diverge when a phrasing needs it.

**Revisit when:** the first scorecard (PR 13) shows a claim failing on answers a person would accept, or S2's "doesn't blame notifications" (PR 14) needs a negation-aware check.

## 2026-11-28: Shape the agent loop, its traces and the `triage` CLI

**Context:** PR 11 adds the agent loop the CLI and evals share (FR-27 to FR-31). The PRD wants a hand-written loop with a 12-call cap, a JSON trace per run, a model flag defaulting to Sonnet 5.5 and a scenario flag. It doesn't say how to count the cap when one turn asks for several calls, how to call Claude (tool choice, thinking, caching), or what the trace holds beyond "messages, tool calls, arguments, results, token usage, latency".

**Decision:**

- The loop connects to a fresh server and acknowledgement store per run through a real MCP client over an in-memory transport (`src/agent/mcp.ts`). Tool calls take the same protocol path as any client, so SDK validation errors and `_meta` error kinds reach the trace unchanged.
- MCP tools become Claude tools as published, minus `$schema`. No `strict: true`: strict decoding would guarantee valid arguments, and the argument-validity scorer exists to catch invalid ones.
- `tool_choice` is `auto`. Forcing a tool (`any` or `tool`) returns a 400 on Sonnet 5.5 (PRD correction in the plan), so the system prompt steers instead.
- Thinking is left at the default (adaptive on all three models) with `effort: "medium"`, per the plan's cost estimate. PR 13 measures it. Top-level `cache_control` caches the tools, system prompt and earlier turns, so each turn pays mostly cache reads. The system prompt is a constant with no dates or IDs, so the prefix stays byte-identical across runs.
- The whole assistant `content` is appended each turn, thinking blocks included, and history is never edited. All results from one turn go back in one user message.
- The cap counts tool calls, not turns. When a turn asks for more calls than are left, the loop runs the ones that fit, in order, then stops with status `tool_cap`. A separate 20-request backstop covers `pause_turn` loops. `refusal`, `max_tokens`, a finished turn with no text (`empty_answer`) and API errors end the run with a status and a message a person can act on; tool calls in a cut-off response are not run. The loop never throws for API errors, so the CLI always writes a trace.
- The CLI asks for the server-side refusal fallback (`fallbacks: "default"`) on Sonnet 5.5 and Opus 5.5; `--no-fallback` turns it off. Evals will run with it off, so a score measures one model. Haiku 5.5 has no server-side fallback, so the flag is ignored there. The trace records the model that served each turn, and a fallback turn is priced per model from `usage.iterations`.
- `--model` accepts only models in the pricing table (`src/agent/pricing.ts`), so every run has a cost. Unknown models get the list of accepted ones.
- Traces are versioned JSON in `.traces/` (gitignored): status, final text, each tool call with arguments, result, error kind and latency, per-turn usage, cost and latency, totals, the system prompt, tool names and the full message history.
- Output is plain text that reads the same without color: errors say `ERROR (kind)`. Color appears only on a terminal and never when `NO_COLOR` is set. Progress goes to stderr, the report to stdout. Exit codes: 0 answered, 1 no answer or no key, 2 bad arguments.
- Without `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`) the CLI prints what to do and exits before connecting. It doesn't try other credential sources, such as an `ant auth login` profile.

**Trade-off:** running part of a parallel batch at the cap leaves the model's other calls unanswered, but the run is stopping anyway and the trace shows which ran. Pricing is a hand-kept table that will drift from the published rates. Haiku's higher rate above 100K-token prompts isn't modeled, since a triage run stays far below that. The system prompt overlaps the `triage_outage` prompt and could drift from it.

**Revisit when:** PR 13 measures cost and pass rate at other effort levels, an eval shows the model ignoring `auto` tool choice, or a run needs more than 12 calls to answer a fair question.

## 2026-11-27: Shape the catalog and runbook resources and the `triage_outage` prompt

**Context:** PR 10 adds the PRD's 2 resources and 1 prompt (FR-18 to FR-20). The PRD gives the catalog's content ("all services with team, tier, SLOs, dependencies") but no format, says runbooks are markdown, and says the prompt returns "a structured triage instruction". It doesn't say what a bad runbook URI or a bad prompt argument returns.

**Decision:**

- `catalog://services` is JSON (`application/json`). Each service carries its team (ID, name, escalation channel), tier, SLOs, `depends_on` and `depended_on_by`, each edge with its kind. Both directions are listed, so a reader doesn't have to invert the graph to see blast radius. It has no live status and reads the same in every scenario; its description sends the reader to `get_service_health` for that.
- `runbook://{runbook_id}` is a URI template. Its list callback enumerates all 12 runbooks with titles, and it completes `runbook_id` by prefix (`RB-1` gives `RB-10` to `RB-12`). The markdown has the same sections as `find_runbook`'s text, plus the escalation team's name and channel.
- Only the canonical ID resolves (`runbook://RB-07`, not `runbook://rb-7`), so each runbook has one address a client can cache. A miss reuses `findById` for its message: a different spelling of a real ID names the canonical URI, a near miss gets up to 3 digit-typo suggestions, and anything else gets an example URI.
- A miss is a protocol error (`ResourceNotFoundError`, sent as `-32602` with `data.uri`), not a tool-error result. The 2026-07-28 spec requires this for `resources/read`, and tool-error results exist only for tools. Likewise, a missing, empty or overlong `symptom` is the SDK's invalid-params error. The CLAUDE.md rule against protocol errors covers tool input, which these aren't.
- The prompt is one user message: the symptom between `<symptom>` markers with a note to treat it as data, then six numbered steps (investigate, identify the root cause, find the runbook, find on-call, draft a status update, take no action), the sections to answer with, and a rule to cite only IDs a tool returned. The no-action sentence is exported as `NO_ACTION_RULE` so tests can check it word for word.
- The prompt steers against the scenario traps without naming them: "the service showing symptoms is often not the one that broke" (S1), "a deploy is only a suspect if its service is unhealthy or on the failing path" (S1's `notifications` deploy), and "if a named service doesn't exist, say so and stop" (S4). The CLI agent and evals use their own system prompt (PR 11), so this prompt doesn't move eval scores.

**Trade-off:** strict URIs reject spellings `find_runbook` accepts, so a client that guesses a URI gets an error instead of the runbook. The error names the right URI, and listed resources always use it. The markers around the symptom don't stop a determined injection; they only make the boundary clear.

**Revisit when:** a client needs the catalog as markdown for display, the prompt and the agent's system prompt start to drift, or an eval shows a model following text inside the symptom.

## 2026-11-27: Shape the runbook, on-call and acknowledgement tools, and reword RB-05

**Context:** PR 9 adds the last three MVP tools: `find_runbook`, `get_oncall` and `acknowledge_incident`. The PRD gives them no `response_format` and no `limit`. It doesn't say what a symptom search returns, and doesn't say how to annotate the write tool beyond "non-read-only and non-idempotent". While building `find_runbook`, `checkout latency`, the most likely S1 query, ranked RB-05 (checkout error rate) above RB-07 (payment-gateway latency).

**Decision:**

- A `find_runbook` symptom search returns the best match in full plus the next-best matches as ID, title and services, capped by `limit` (default 5, max 20) with the usual "N more not shown" line. The model gets the steps in one call and can still choose a different runbook.
- `find_runbook` has no `response_format`. Every part of a runbook is a step the on-call may need, and a concise form small enough for FR-15's 40% would drop the diagnostic or rollback steps. `get_oncall` and `acknowledge_incident` return a few short fields, so a concise form would be the same.
- Exactly-one inputs (`runbook_id` or `symptom`, `team` or `service`) are checked in the handler as `invalid_argument`, per the plan. A symptom that is only a runbook ID, a service passed as `team`, and a team passed as `service` each get a message naming the call to make instead.
- Runbook IDs reuse `findById(RUNBOOK_ID, ...)`. With 12 two-digit IDs, every well-formed ID is one digit away from a real one, so a missing runbook always has a suggestion. The message also offers `symptom` search.
- `acknowledge_incident` is annotated `readOnlyHint: false`, `idempotentHint: false`, `destructiveHint: false` (it only adds a record) and `openWorldHint: false`. Its input reuses `AckSummarySchema`, which now carries field messages, so the store and the schema can't disagree and a bad summary never reaches the store's RangeError. Severity is the strict `SEV1` to `SEV4` enum, so `sev2` is a validation error that lists the accepted values. The result adds the owning `team_id` (FR-17).
- RB-05's symptom "Errors without a matching rise in latency" is now "Errors while response times stay normal". Search has no negation (2026-11-23), so the old wording matched `latency`. Since `checkout` is the rarer word, RB-05 won. With the new wording, `checkout latency` and `checkout is slow` rank RB-07 first, and `checkout errors` still ranks RB-05 first. No answer key exists yet, so no eval score moved.
- One server test now covers all 8 tools: exactly 8, read-only annotations except the write tool, "Use when", "Do not use for" and a runnable example in every description, and p95 under 50 ms over 40 calls of each example. The FR-15 test measures every tool with a `response_format` across every scenario, using chars/4 as the token proxy. It fails if a new tool takes `response_format` but has no reference calls.

**Trade-off:** returning the whole best-match runbook costs 800 to 1,200 characters even when the model picks another one. The wording fix tunes data to the search instead of adding negation, so other "without X" phrasings can still mislead. The p95 test measures the in-memory transport, not HTTP.

**Revisit when:** evals show the model reading the wrong runbook after a symptom search, or a fixture needs negation to rank correctly.

## 2026-11-26: Match record IDs by their number, and shape the deploy and incident tools

**Context:** PR 8 adds `list_recent_deploys`, `search_incidents` and `get_incident`. The 2026-11-22 entry left IDs needing their own "did you mean" rule, because name matching treats the shared `INC-` prefix as a match. The PRD gives `list_recent_deploys` and `search_incidents` no `response_format`, gives `list_recent_deploys` no `limit`, and says an empty search returns "a message with a suggestion to broaden".

**Decision:**

- `src/domain/ids.ts` parses IDs forgivingly: case, separators and zero padding don't matter, and a bare number is accepted (`inc 142`, `INC0142`, `INC-142` and `142` all read as `INC-0142`). Each tool already says which kind of ID it takes, so a bare number can't be ambiguous.
- A missing ID gets suggestions only when they are one digit typo away (one changed digit, or two neighbouring digits swapped), nearest number first, at most 3. `INC-0143` suggests `INC-0142`, `INC-0144` and `INC-0141`. `INC-9999` gets none, so the message points to `search_incidents` instead. PR 9 reuses this for runbook IDs (`RUNBOOK_ID` is already defined).
- Input that isn't an incident ID at all (`RB-07`, a sentence) is `invalid_argument`. A well-formed ID that doesn't exist is `not_found`.
- `get_incident` input is a plain string capped at 20 characters, not the fixture regex, so a near-miss spelling gets parsed or a helpful message instead of a bare SDK validation error.
- Concise `get_incident` gives the root cause and runbook. Symptoms, resolution and postmortem come with `detailed`. Across all 30 incidents, concise is 33% of detailed (FR-15 allows 40%).
- `search_incidents` and `list_recent_deploys` take no `response_format`: they return summaries, and FR-15 asks it only of tools that return entity details. Both take `limit`, like every list tool.
- An empty search is a tool error of kind `empty` (as the plan intended), with a next step that depends on whether `service` was passed. No deploys in the window is a normal result, not an error. In S2 "nothing shipped to auth" is evidence the model should use, not a failed call.
- A `search_incidents` query that is only an incident ID (`INC-0142`) is `invalid_argument` with a message that names the `get_incident` call to make. Search would split it into `inc` and `0142`, which match nothing. A bare number like `503` is still a keyword.

**Trade-off:** suggestions for a typo can point at an unrelated incident. They are hints the model must check, and the eval's hallucinated-ID scorer only checks that suggested IDs exist. Moving the resolution to `detailed` means the model needs a second call to see how INC-0142 was fixed, though RB-07 also has the rollback steps.

**Revisit when:** evals show the model stopping at concise `get_incident` without learning the fix, or repeating a pasted ID in `search_incidents` after the error.

## 2026-11-24: Set the tool pattern: SDK input validation, strict inputs, error kinds in `_meta`, and a `limit` on every list

**Context:** PR 7 adds the first two tools, and the other six copy their pattern. FR-9 wants invalid input to name the field and the accepted values. The plan wants each error to carry a kind (`invalid_argument`, `not_found`, `empty`) so the argument-validity scorer can tell a bad call from an unlucky one. FR-13 wants lists capped with a way to narrow them, but the PRD gives `get_service_health` and `get_service_dependencies` no `limit` input.

**Decision:**

- Input validation stays with the SDK. It checks the Zod schema before the handler runs and answers with a tool error (`isError: true`, never a protocol error) whose text starts `Input validation error:` and lists each field with its message. Our schemas set those messages, so they name the accepted values (`depth must be a whole number from 1 to 3`).
- Input schemas are `z.strictObject`, published with `additionalProperties: false`. With a plain object, a misspelled `service_id` is silently dropped, and `get_service_health` would answer for every unhealthy service instead of the one the model asked about.
- Errors a handler returns carry `{ kind, suggestions }` under `_meta["triage-mcp/error"]`. Structured content can't hold it, because it must match the tool's output schema. The model reads only the text, and scorers read `_meta`; SDK validation errors have no `_meta` and count as `invalid_argument` by their text prefix.
- Both tools take `limit` (default 5, max 20), from one shared schema that PRs 8 and 9 reuse. It is the only way to see past the cap: today no scenario has more than 4 unhealthy services, but a walk from `core-db` reaches 8.
- `get_service_dependencies` splits each service's edges into `via` (from neighbours one hop nearer the start: the shortest paths) and `also_via` (the rest). One combined list read as if `checkout-api`, one hop from `core-db`, were reached through `auth`.
- Concise `get_service_health` gives each service's status and only its breached SLOs, so a healthy service is one line with no numbers. `detailed` adds the rest of the record: owner, tier, description, both SLO checks, throughput and logs. Showing both SLO checks in concise would make it 62% of detailed (FR-15 allows 40%); this shape is 15% for the text and 30% for the whole result across all scenarios.
- Server code may not call `console.log`; a Biome override on `src/**` enforces it (stdout is the stdio protocol channel).

**Trade-off:** SDK validation messages are joined into one line and carry no suggestions. A handler-side parse could add them, but the published schema would then have to be looser than the real one.

**Revisit when:** evals show the model repeating an invalid call after reading the SDK's message, or a client that rejects `_meta` on tool results.

## 2026-11-23: Rank keyword search by field weight and term rarity, and number acknowledgements per store

**Context:** The PRD asks for keyword search over incidents and runbooks but doesn't say how to rank results. S1 and S2 depend on the right record coming first: `checkout latency` must rank INC-0142 above the look-alike decoys (INC-0131, INC-0141), and RB-07 above RB-05. FR-16 asks for a confirmation ID without giving its format.

**Decision:**

- Search terms are lowercased words with stopwords removed, light suffix stripping (`deployed` matches `deploy`), and a short synonym table (`slow` and `p95` mean latency, `unauthorized` means 401, `502` means 5xx).
- Each query term scores the weight of the most important field it appears in (incidents: title 3, symptoms and root-cause service 2, root-cause summary and affected services 1; runbooks: title 3, symptoms and services 2), times its rarity across the records searched. Ties go to the newer incident or the earlier runbook.
- A query with only stopwords lists the given service's incidents newest first, or nothing if no service was given.
- The domain returns every match; tools cap the list.
- Confirmation IDs are `ACK-0001`, counting up per store, with an injectable clock. Each eval trial gets its own store, so IDs are predictable in traces. A store keeps the newest 1,000 acknowledgements.

**Trade-off:** there is no negation, so "no recent deploy" still matches `deploy`. The synonym table is hand-tuned to the fixtures and must be kept small to stay explainable. `ACK-` IDs repeat across processes, but acknowledgements never outlive one.

**Revisit when:** evals show the model's queries missing an incident it should find, or a decoy outranking the answer.

## 2026-11-22: List unhealthy dependencies first and suggest loose matches for names only

**Context:** Lists cap at 5 by default, and a dependency walk can be longer. In S6, walking downstream from `core-db` by distance alone puts both failing services, `search-index` and `web-app`, after the cap. Separately, FR-14 asks for "up to 3 closest" matches without saying what to do when nothing is close.

**Decision:**

- `walkDependencies` orders by status (down, degraded, healthy), then depth, then catalog order. Each result carries its depth and the edges that reached it, so the graph's shape isn't lost.
- Service lookup resolves only exact IDs and names, after normalizing case and separators. Anything else is not found.
- For named records (services, teams), a suggestion must share a word with the query or be at least 60% similar overall. Words match if they are identical (2+ characters), one is a prefix of the other (3+), they start with the same 5 characters, or they are one edit apart (4+). A query with no such match, like `kafka`, gets none instead of 3 arbitrary services.
- These rules are loose, so some unrelated queries do match (`apple` suggests `web-app`, `checking` suggests `checkout-api`). That is accepted because suggestions are hints and are never resolved.
- The matcher doesn't take bare IDs, and `name` is required to enforce it. Every incident ID shares `INC-`, so `INC-banana` would suggest 3 real incidents, which the hallucinated-ID scorer couldn't catch. Ignoring the shared word isn't enough: `INC-9999` still passes 60% similarity on the prefix. IDs need a rule that compares the numeric part, starting with `get_incident` in PR 8 and reusable for runbooks in PR 9.

**Trade-off:** output isn't in hop order, and a not-found error can have no suggestions. Its message then needs another next step, such as how to list valid services.

**Revisit when:** evals show the model misreading the order, following a loose suggestion to the wrong service, or getting stuck after an empty suggestion list.

## 2026-11-20: Give incidents a relative `days_before_start`

**Context:** The PRD's Incident has no timestamp, but an incident history without one can't say which incidents are recent, and real postmortems are dated. `CLAUDE.md` requires relative times.

**Decision:** Add `days_before_start` (1 to 730) to each incident. Days fit the scale of incident history better than `minutes_before_start`, which deploys use. Higher incident IDs are more recent, and a test enforces that.

**Revisit when:** a tool needs to filter incidents by time window; that window should then be in days too.

## 2026-11-20: Store signals as a healthy baseline plus per-scenario overrides

**Context:** The PRD stores one SignalSnapshot per service per scenario, and a Scenario lists `signal_snapshot_ids[]` and `deploy_ids[]`. With 10 services and 5 data sets that is 50 snapshots, most of them identical healthy records, which hides what each scenario actually changes.

**Decision:**

- `fixtures/base/signals.json` holds one healthy signal per service. Each `fixtures/scenarios/<id>.json` lists only `signal_overrides` (service ID plus the changed fields) and its `deploys`.
- `src/domain/scenarios.ts` resolves these at load into the PRD's shape: a full snapshot per service per scenario with `scenario_id`, and deploys with `scenario_id`. Tools see the PRD shape; only the storage differs.
- Snapshots get no IDs and scenarios no `signal_snapshot_ids[]` or `deploy_ids[]`. A snapshot is identified by scenario and service, and nothing references one by ID. Deploys keep stable `DEP-####` IDs.
- S5 reuses S1's data with `extends: "checkout-latency"` instead of a copy, so the two can't drift apart.
- The loader rejects a status that contradicts the SLOs (healthy but over the p95 SLO or error budget, or degraded while within both), so fixtures can't disagree with the SLO comparison `get_service_health` will report.

**Revisit when:** a scenario needs to remove a service or change the catalog, which overrides can't express.

## 2026-11-19: Pin Evalite to 1.0.0-beta.16 and Vitest to 4.1

**Context:** Evalite has no Vitest dependency of its own. It loads the repo's Vitest but imports `@vitest/runner` 4 directly, so Vitest 5 in the repo meant two incompatible runners. Evalite 0.19.0 also needed `better-sqlite3@^11.6.0`, which doesn't build on Node 26 and was forced to 13.x through a pnpm override.

**Decision:**

- Pin `evalite` to exactly `1.0.0-beta.16` (the line the PRD's docs link points to). `better-sqlite3` is an optional peer there, and storage defaults to in-memory.
- Pin `vitest` and `@vitest/coverage-v8` to `^4.1.12`, which matches the PRD's Vitest 4.1 and supports Node 26.
- Remove the `better-sqlite3` override and its `allowBuilds` entry. This replaces the 2026-10-29 entry, which is no longer needed.
- Dependabot ignores Vitest major updates and all Evalite updates, so a routine bump can't bring the mismatch back.

**Verified on Node 26.13.0:** a stub `.eval.ts` with `trialCount: 3` and no API call ran under `evalite run`. `--outputPath` wrote JSON, `evalite export` wrote the static UI, and `runEvalite` from `evalite/runner` ran with `scoreThreshold: 0`.

**Risk:** this is a beta, last released in February 2026. In-memory storage means the UI keeps no run history unless SQLite storage is added.

**Revisit when:** Evalite 1.0 ships stable or declares Vitest as a dependency. If Evalite breaks, the fallback is a thin runner of our own around the same scorers.

## 2026-11-19: Keep pnpm 12

**Context:** The PRD specifies pnpm 11. The repo already uses pnpm 12.16.1 through `packageManager` and `devEngines`.

**Decision:** Keep pnpm 12. Nothing in the plan depends on pnpm 11 behaviour.
