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
	// Sequential trials would exceed the 10-minute NFR. Each trial also
	// counts against the spend guard's overshoot (evals/ledger.ts).
	maxConcurrency: 6,
	// report.ts decides pass or fail; Evalite's average can't express
	// "2 of 3 trials" or zero tolerance.
	scoreThreshold: 0,
	// The cache only covers AI SDK models; the agent calls the Claude SDK.
	cache: false,
});
