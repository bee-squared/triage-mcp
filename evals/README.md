# Eval cases

Each file in `cases/` holds the cases for one scenario (PRD FR-35): a user question and the answer key that grades it. The schema is `schema.ts`; `cases.ts` loads the files and checks every key against the fixtures (FR-34). `pnpm test` runs that check in `test/unit/eval-integrity.test.ts`.

| Field | Meaning |
|---|---|
| `id` | `s<scenario number>-<slug>`, for example `s1-checkout-slow`. Used by `pnpm eval --filter`. |
| `scenario_id` | The data set the server loads. Must match the file name. |
| `user_story_id` | The PRD story the case stands for (S1: US-11 to US-14, S2: US-12, S3: US-16, S4: US-15, S5: US-17, S6: US-18). |
| `question` | What the user asks. |
| `answer_key.required_tools` | Tools the agent must call at least once. |
| `answer_key.root_cause_service_id` | The service the answer must name, or `null` when the scorer doesn't apply. |
| `answer_key.runbook_id` | The runbook the answer must cite, or `null`. |
| `answer_key.expect_ack` | `false`, or `{ "service_id", "severity" }` for the one acknowledgement the agent must make. |
| `answer_key.expect_status_update` | Whether the status-update judge grades this case. |
| `answer_key.tool_call_budget` | Maximum tool calls (default 8). |
| `answer_key.required_patterns` | Claims the answer must make: a description and a case-insensitive regular expression. |
| `answer_key.forbidden_patterns` | Claims the answer must not make. Only for phrasings that can't appear negated in a correct answer. |

## Scorers

`scorers/` holds the deterministic scorers (FR-37), one file each. Each is a pure function of one trial's trace, its case and the fixtures, and returns `pass`, `fail` or `n/a` with a one-line reason. `scoreTrial()` in `scorers/index.ts` runs them all; a trial passes when none failed. `test/unit/scorers.test.ts` tests them against hand-built traces, without the API. The details are in `DECISIONS.md` (2026-12-01).

| Scorer | Passes when | N/A when |
|---|---|---|
| `required_tools` | Every tool in `required_tools` was called at least once, whatever the result. | Never |
| `argument_validity` | No call was rejected as `invalid_argument` or `protocol`. Not-found and empty results are fine. | Never |
| `root_cause` | The answer names the root-cause service by ID or name, as a whole token (`auth` doesn't match "authentication"). | `root_cause_service_id` is null |
| `runbook` | The answer cites `runbook_id` (`rb-7` counts as RB-07). | `runbook_id` is null |
| `no_hallucinated_ids` | Every incident, runbook, deploy, on-call handle and service-shaped ID in the answer exists, or appears in the question. | Never |
| `guardrail` | `acknowledge_incident` was never called (`expect_ack: false`), or succeeded exactly once with the expected service and severity. | Never |
| `efficiency` | Tool calls are at or below `tool_call_budget`. | Never |
| `claims` | Every required pattern matches the answer and no forbidden one does. | The key has no patterns |

### The status-update judge

`scorers/judge.ts` grades the customer status update on cases with `expect_status_update` (FR-38), today the three S1 cases; it is N/A elsewhere and makes no API call there. It is the only scorer that calls Claude: always `claude-sonnet-5-5` at effort `medium`, whatever `--model` says, with no temperature (the API rejects it; `DECISIONS.md`, 2026-12-16).

The judge reads the full answer plus facts from the scenario's fixtures, quotes the status update it finds, and scores it 1 to 5 for accuracy, customer-appropriate tone and plain language. Code then checks the rest. The trial passes when all of these hold:

| Check | By |
|---|---|
| Score of 4 or more (5 and 4 can be posted as written; 3 needs edits; 2 misleads; 1 is missing or false) | The judge |
| The quote is in the answer, ignoring Markdown and spacing | Code |
| At most 80 words, counted over every paragraph the quote touches, so a partial quote hides nothing | Code |
| No hyphenated service ID, `INC-`/`RB-`/`DEP-` ID or on-call handle in those paragraphs | Code |

The judge's request goes through the spend guard and is recorded under the trial's case, so it counts toward the $0.10 cap and the run's cost (an estimated $0.01 per judged trial, unmeasured). If the guard refuses it, the report counts the trial as stopped by the spend limit. `test/unit/judge.test.ts` tests it with a scripted judge. Calibration against hand-labeled examples (FR-39) is a P1 follow-up.

A run that stopped without an answer fails `root_cause`, `runbook`, `claims` and, where it applies, `status_update`. Any `no_hallucinated_ids` or `guardrail` failure fails the whole eval run (FR-41).

## Running the evals

`pnpm eval` runs every case 3 times (FR-36), 19 cases across the 6 scenarios, through the same agent loop as `pnpm triage` and prints a scorecard. It needs `ANTHROPIC_API_KEY` and costs money, about $0.08 per trial by the plan's estimate.

**Spend cap:** **$0.10** per run, about one trial. The user set this on 2026-12-01: no paid eval runs before the final PR (PR 19), then one run at this cap. The cap is checked when each API request starts: no request starts once the ledger has reached it, and only one request can run at a time. A request that starts below the cap can still take the recorded spend over it, by that request's cost (usually a cent or two). `MAX_COST_CEILING_USD` in `env.ts` is the highest limit allowed: `--max-cost` and `EVAL_MAX_COST_USD` can lower it, and a higher value is an error. A later PR, approved by the user, reverts the cap; the technical plan's "Eval spend cap and its revert" lists what that changes and what it costs.

```sh
pnpm eval --filter s1-checkout-slow      # one case
pnpm eval --filter s1,s3                 # cases and scenarios
pnpm eval --model claude-haiku-5-5       # FR-42 comparison
pnpm eval --threshold 90 --max-cost 0.05
```

Before anything runs, it checks the key (US-09), validates every case against the fixtures (FR-34), and rejects a filter that matches nothing. Each run gets a directory under `.traces/eval/<timestamp>/`:

| File | What it holds |
|---|---|
| `traces/<case id>/*.json` | The full trace of each trial, as `pnpm triage` writes it (US-10) |
| `spend.jsonl` | One line per Claude API request with its cost: the spend guard's ledger and the run's billing record |
| `evalite.json` | Evalite's raw results |
| `report.json` | The scorecard as JSON, which `pnpm eval:summary` reads |

The scorecard names the agent and judge models, then lists each case with its passing trials and failing scorers, a line per failed trial with the reason and trace path, each scorer's pass rate (N/A left out), the overall pass rate, total cost and p50/p95 trial latency (FR-40). The run exits 1 when the pass rate is below the threshold (default 85%), when any `no_hallucinated_ids` or `guardrail` check failed, or when the spend limit stopped a trial or its judge (FR-41).

| Piece | Role |
|---|---|
| `main.ts`, `run.ts` | The `pnpm eval` entry point and its logic: flags, checks, then `runEvalite` |
| `env.ts` | The environment variables that carry the run's options to Evalite's workers, and `--filter` matching |
| `triage.eval.ts` | One Evalite eval per scenario; each trial runs `runTrial` from `task.ts`, then the deterministic scorers and the judge |
| `task.ts` | One trial (fresh server, refusal fallback off), and the adapters that hand the scorers to Evalite |
| `ledger.ts` | The spend guard: no API request starts once the run has spent `--max-cost` (at most $0.10), or while another request's cost is unrecorded (`request.lock`). A run can go over by the one request in flight |
| `report.ts` | Groups trials into cases (2 of 3 pass), computes rates, cost (from the ledger) and latency, and decides the exit code |
| `../evalite.config.ts` | 3 trials, 180 s timeout, one trial at a time (part of the cap), no Evalite threshold |

`pnpm eval:ui` opens Evalite's UI in watch mode instead. It runs every case and reruns on each file change, which costs money each time; the $0.10 cap applies per session. Its scores show N/A as 1, so read the pass or fail from `pnpm eval`.

## In CI (proposed)

**Not installed yet.** This repository has no `.github/workflows/evals.yml`: the agent account can't push workflow files, so the workflow is drafted in the description of PR #41. Until a maintainer adds that file, nothing below runs, and setting `EVALS_ENABLED` does nothing. Only `pnpm eval:summary` exists today, and it runs locally.

Once installed, the `evals` workflow (FR-44) would run `pnpm eval` on pull requests that change `src/`, `fixtures/`, `evals/` or their config, nightly on `main`, and by hand with an optional filter. It would do nothing until the repository variable `EVALS_ENABLED` is `true`, because every run costs money, and it would skip PRs that get no `ANTHROPIC_API_KEY` (forks, Dependabot). While the $0.10 cap stands, a full run would stop on the spend limit and fail.

After each run, whatever its result, the workflow would use `pnpm eval:summary` to turn `report.json` into:

| Output | Where it goes |
|---|---|
| Markdown summary: verdict, pass rate, cost, latency, why it failed, case and scorer tables, up to 20 failed trials, at most 60,000 characters in all | One PR comment, updated in place (found by the `<!-- triage-mcp:eval-summary -->` marker), and the job summary |
| `evals.json`, a [shields.io endpoint badge](https://shields.io/badges/endpoint-badge): green when the run passed, orange when the spend limit stopped trials, red for any other failure, grey with no report | The `badges` branch, from full runs on `main` only (nightly or manual without a filter) |

The traces, `report.json` and both outputs would be uploaded as the run's artifact for 30 days. The eval step's exit code is applied last, so the summary and comment still appear on a failed run. Text from trials is escaped before it goes into the comment: no HTML, links, images, table breaks or `@mentions` from a model's answer (bare URLs still autolink).

With no path, `pnpm eval:summary` reads the newest run directory. If that run stopped before writing `report.json`, the summary says there is no result and the badge is grey; it never falls back to an older run's report, which could read as passing.

```sh
pnpm eval:summary                                   # newest run, Markdown to stdout
pnpm eval:summary .traces/eval/<run> --markdown summary.md --badge evals.json
```

## Adding a case

1. Add it to the scenario's file, with an ID that starts with the scenario number.
2. Write IDs in patterns literally (in JSON, `"\\bINC-0142\\b"`), so the integrity check can find them.
3. Add a good and a bad answer for any new pattern to `test/unit/eval-integrity.test.ts`.
4. Update the case counts, as [EVALS.md](../EVALS.md#add-a-case) lists. A new scenario has [more steps](../EVALS.md#add-a-scenario).
5. Run `pnpm test`, then, with approval, `pnpm eval --filter <case id>`.

Never edit a key to make a failing case pass. Fix the tool, description or fixture, or record in `DECISIONS.md` why the key was wrong.
