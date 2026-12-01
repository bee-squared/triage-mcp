import { defineConfig } from "evalite/config";
import { ensureRunDir } from "./evals/env.js";

// Evalite settings for `pnpm eval` and `pnpm eval:ui` (technical plan,
// "Project code still needed").

// Evalite loads this file in the main process before it starts its workers,
// and the workers inherit the environment. `pnpm eval` has already chosen a
// run directory; plain `evalite watch` gets a fresh one here, so each UI
// session has its own traces and its own spend ledger.
ensureRunDir(process.env);

export default defineConfig({
	// FR-36: 3 trials per case. report.ts groups them and needs 2 to pass.
	trialCount: 3,
	// An agent trial makes several model calls; Evalite's 30 s default is
	// too short for one.
	testTimeout: 180_000,
	// One trial at a time, so only one request can be in flight when the
	// $0.10 spend cap is crossed (evals/ledger.ts). Part of the spend cap the
	// user set on 2026-12-01: a full run this way would break the 10-minute
	// NFR, so the planned revert sets this back to about 6 (technical plan,
	// "Eval spend cap and its revert").
	maxConcurrency: 1,
	// report.ts decides pass or fail; Evalite's average can't express
	// "2 of 3 trials" or zero tolerance.
	scoreThreshold: 0,
	// The cache only covers AI SDK models; the agent calls the Claude SDK.
	cache: false,
});
