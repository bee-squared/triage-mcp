---
description: Run the eval suite (or a filtered part of it) and summarize the failures
argument-hint: "[case IDs or prefixes, e.g. s1 or s1-checkout-slow,s3]"
---

Run the TriageMCP evals and explain what failed.

0. **Spend cap (user decision, 2026-12-01):** no paid eval runs before the final PR (PR 19). Before PR 19, don't run this and don't ask the user to: say the evals are paused and stop. At PR 19, ask once, for a run capped at $0.10 (the default and the ceiling in `evals/env.ts`). Never raise the cap without the user's explicit approval; the technical plan's "Eval spend cap and its revert" covers the later revert.
1. `pnpm eval` calls the Claude API and costs money (about $0.08 per trial, 3 trials per case). Before running anything, tell the user which cases will run and ask for approval. Don't run it without a yes, even if you ran it earlier in this session.
2. Inside a sandbox with no `ANTHROPIC_API_KEY`, don't try: ask the user to run the command and paste the output, or the path to its `report.json`.
3. With approval, run `pnpm eval --filter $ARGUMENTS` (or `pnpm eval` if no arguments were given). Prefer a filter while iterating.
4. Read the scorecard. For each failed trial, open the trace file it names (`.traces/eval/<run>/traces/<case>/...json`) and find the tool call or sentence that went wrong.
5. Summarize: the pass rate against the 85% threshold, any `no_hallucinated_ids` or `guardrail` failure (each fails the run on its own), the cost and latency, and, per failing case, the likely cause and a fix to the tool, description or fixture.

Never edit an answer key in `evals/cases/` to make a case pass. If a key looks wrong, say why and propose a `DECISIONS.md` entry instead. If a fix moves scores, record before and after in `CHANGELOG.md`.
