import { defineConfig } from "evalite/config";
import { ensureRunDir, loadEnvFiles } from "./evals/env.js";

// Evalite settings for `pnpm eval` and `pnpm eval:ui` (technical plan,
// "Project code still needed").

// Evalite loads this file in the main process before it starts its workers,
// and the workers inherit the environment. Plain `evalite watch` (`pnpm
// eval:ui`) doesn't go through evals/main.ts, so the .env files are loaded
// here too; for `pnpm eval` this changes nothing. `pnpm eval` has already
// chosen a run directory; `evalite watch` gets a fresh one here, so each UI
// session has its own traces and its own spend ledger.
loadEnvFiles();
ensureRunDir(process.env);

export default defineConfig({
	// FR-36: 3 trials per case. report.ts groups them and needs 2 to pass.
	trialCount: 3,
	// An agent trial makes several model calls; Evalite's 30 s default is
	// too short for one.
	// When a trial outlives this, Vitest starts the next one without
	// stopping it. The spend guard's request lock (evals/ledger.ts) keeps
	// the cap anyway: no request starts while another's cost is unrecorded.
	testTimeout: 180_000,
	// One trial at a time, so trials don't wait on each other's request lock
	// (evals/ledger.ts). Part of the spend cap the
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
