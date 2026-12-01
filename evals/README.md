# Eval cases

Each file in `cases/` holds the cases for one scenario (PRD FR-35): a user question and the answer key that grades it. The schema is `schema.ts`; `cases.ts` loads the files and checks every key against the fixtures (FR-34). `pnpm test` runs that check in `test/unit/eval-integrity.test.ts`.

| Field | Meaning |
|---|---|
| `id` | `s<scenario number>-<slug>`, for example `s1-checkout-slow`. Used by `pnpm eval --filter`. |
| `scenario_id` | The data set the server loads. Must match the file name. |
| `user_story_id` | The PRD story the case stands for (S1: US-11 to US-14, S3: US-16, S4: US-15). |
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

A run that stopped without an answer fails `root_cause`, `runbook` and `claims`. Any `no_hallucinated_ids` or `guardrail` failure fails the whole eval run (FR-41).

## Adding a case

1. Add it to the scenario's file, with an ID that starts with the scenario number.
2. Write IDs in patterns literally (in JSON, `"\\bINC-0142\\b"`), so the integrity check can find them.
3. Add a good and a bad answer for any new pattern to `test/unit/eval-integrity.test.ts`.
4. Run `pnpm test`.

Never edit a key to make a failing case pass. Fix the tool, description or fixture, or record in `DECISIONS.md` why the key was wrong.
