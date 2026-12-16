import { runEvalite } from "evalite/runner";
import { loadEnvFiles } from "./env.js";
import { main } from "./run.js";

// Entry point for `pnpm eval`. Loads .env.local and .env if they exist, as
// `pnpm triage` does, then hands over to `main` in run.ts.

loadEnvFiles();

process.exitCode = await main(process.argv.slice(2), {
	env: process.env,
	stdout: process.stdout,
	stderr: process.stderr,
	runEvalite,
});
