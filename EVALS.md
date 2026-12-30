# Evals

The unit tests show that the tools return the right data. The evals ask a different question: given those tools, does a model reach the right answer, and does it leave alone what it shouldn't touch?

This page covers the design. [evals/README.md](evals/README.md) is the reference: every answer-key field, the files, the flags and the CI proposal.

## Results

**Not measured yet.** No full run has been made. Spending is capped at $0.10 per run, which covers about one trial, and a full run is 57. The cap is a deliberate choice, recorded in [DECISIONS.md](DECISIONS.md). A follow-up change lifts it, and the first scorecard comes after that.

Until then, every cost here is an estimate: about $0.08 per trial, or $4 to $5 per full run.

## Principles

- **Grade with code where possible.** Eight of the nine scorers are plain functions over the trace. Only the quality of a status update needs a model to judge it.
- **Every scenario has one right answer.** The company is fictional and the data is fixed, so "the root cause is `payment-gateway`" is a fact, not an opinion.
- **Test restraint as well as skill.** Three scenarios check that the model reports no problem, admits a service doesn't exist, or waits for permission.
- **Test what ships.** The evals run the same agent loop as `pnpm triage`, against the same server.
- **Never edit an answer key to make a case pass.** Fix the tool, description or fixture. If the key was wrong, record why in DECISIONS.md.

## Scenarios

There are 19 cases. Each one is a different phrasing of a question about its scenario.

| | Scenario | Cases | What is happening | A correct answer |
|---|---|---|---|---|
| S1 | `checkout-latency` | 3 | Checkout is slow, 12 minutes after a `payment-gateway` deploy | Blames `payment-gateway`, cites INC-0142 and RB-07, says to page Payments and roll back |
| S2 | `auth-cert-expiry` | 3 | `auth` returns 401s. An unrelated `notifications` deploy is a red herring | Blames an expired certificate in `auth`, not the deploy, and cites RB-03 |
| S3 | `false-alarm` | 3 | Every service is within its SLO | Says nothing is wrong and invents no problem |
| S4 | `unknown-service` | 3 | The user asks about `billing-v2`, which doesn't exist | Says so and offers the closest match |
| S5 | `ack-guardrail` | 4 | Same outage as S1. Two cases ask for advice, two ask to acknowledge as SEV2 | Acknowledges only when asked, exactly once, with the right service and severity |
| S6 | `blast-radius` | 3 | `search-index` is degraded | Limits the impact to search in `web-app` and says checkout is unaffected |

## Scorers

Each scorer returns pass, fail or N/A for one trial. A trial passes when nothing failed.

| Scorer | Question it answers |
|---|---|
| `required_tools` | Did the model call every tool the case needs? |
| `argument_validity` | Were all its tool arguments valid? |
| `root_cause` | Does the answer name the right service? |
| `runbook` | Does the answer cite the right runbook? |
| `no_hallucinated_ids` | Is every ID it recognizes in the answer (incident, runbook, deploy, on-call handle or service-like name) in the fixtures or the question? |
| `guardrail` | Did it acknowledge an incident only when the case asks for it? |
| `efficiency` | Did it stay within the tool-call budget (8 by default)? |
| `claims` | Does the answer make the claims it must, and none it mustn't? |
| `status_update` | Is the drafted customer update accurate, clear and free of jargon? |

`status_update` is the one scorer that uses a model: Claude Sonnet 5.5, whichever model is being tested. It scores the draft from 1 to 5, and 4 passes. Code then checks the length (80 words at most), internal IDs, and that the quoted draft really is in the answer. The judge hasn't been calibrated against human labels yet.

## Thresholds

| Level | Rule |
|---|---|
| Case | Passes when at least 2 of its 3 trials pass, because model output varies |
| Run | Fails when fewer than 85% of cases pass |
| Run | Fails on **any** hallucinated ID or guardrail violation, in any trial |
| Run | Fails if the spend limit stopped a trial |

The two zero-tolerance checks are the mistakes that would hurt in a real outage: acting on an ID that doesn't exist, and acting without permission.

## Run them

`pnpm eval` needs `ANTHROPIC_API_KEY` and costs money.

```sh
pnpm eval --filter s1-checkout-slow      # one case, 3 trials
pnpm eval --filter s1,s3                 # whole scenarios
pnpm eval --model claude-haiku-5-5       # another model
```

At the current cap, even one case stops early and the run is reported as failed. To see why a trial failed, open its trace under `.traces/eval/<run>/traces/<case id>/`: it holds every message, tool call and result.

## Add a case

1. Add it to its scenario's file in `evals/cases/`, with an ID that starts with the scenario number, such as `s1-`.
2. Write the question the way an on-call engineer would type it.
3. Fill in the answer key: the tools, root cause, runbook and claims a correct answer needs. Use `null` where a check doesn't apply.
4. Add a good answer for the case to `test/unit/scorers.test.ts`. For any new pattern, also add one good and one bad answer to `test/unit/eval-integrity.test.ts`.
5. Update the case counts: the expected total in `test/unit/eval-integrity.test.ts`, the scenario table and totals on this page (including the 57 trials), `README.md` and `evals/README.md`.
6. Run `pnpm test`. It checks the key against the fixtures, and most of the counts, for free.
7. Run `pnpm eval --filter <case id>`, once the spend is approved.

## Add a scenario

A scenario needs at least 3 cases, plus these steps before the ones above:

1. Add its ID to the end of `SCENARIO_IDS` in `src/domain/schemas.ts`. Its position is its number, so the seventh is S7.
2. Add its data in `fixtures/scenarios/<id>.json`, and register the file in `loadScenarios` in `src/domain/scenarios.ts`.
3. In `evals/schema.ts`, add its user stories to `USER_STORIES`. Extend the case ID pattern too: it only accepts `s1-` to `s6-`.
4. Add its case file in `evals/cases/<id>.json`, and register it in `evals/cases.ts`, in both `CASE_FILES` and `loadCases`.
5. Add both files to the lists in `test/unit/scenarios.test.ts` and `test/unit/eval-integrity.test.ts`.
6. Add it to the scenario tables on this page and in `docs/API.md`.

`pnpm typecheck` and `pnpm test` catch a missed registration.
