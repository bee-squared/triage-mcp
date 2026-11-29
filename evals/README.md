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

## Adding a case

1. Add it to the scenario's file, with an ID that starts with the scenario number.
2. Write IDs in patterns literally (in JSON, `"\\bINC-0142\\b"`), so the integrity check can find them.
3. Add a good and a bad answer for any new pattern to `test/unit/eval-integrity.test.ts`.
4. Run `pnpm test`.

Never edit a key to make a failing case pass. Fix the tool, description or fixture, or record in `DECISIONS.md` why the key was wrong.
