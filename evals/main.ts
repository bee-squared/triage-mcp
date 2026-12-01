import { runEvalite } from "evalite/runner";
import { main } from "./run.js";

// Entry point for `pnpm eval`. Loads .env.local and .env if they exist, as
// `pnpm triage` does, then hands over to `main` in run.ts.

// loadEnvFile never overrides a variable that is already set, so the shell
// wins over .env.local, which wins over .env.
for (const file of [".env.local", ".env"]) {
	try {
		process.loadEnvFile(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

process.exitCode = await main(process.argv.slice(2), {
	env: process.env,
	stdout: process.stdout,
	stderr: process.stderr,
	runEvalite,
});
