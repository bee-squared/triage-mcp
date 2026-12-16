import { loadEnvFiles } from "../config.js";
import { main } from "./triage-cli.js";

// Entry point for `pnpm triage`. Loads .env.local and .env if they exist
// (a worktree copies both in), then hands over to `main`.

// The shell wins over .env.local, which wins over .env.
loadEnvFiles();

process.exitCode = await main(process.argv.slice(2), {
	env: process.env,
	stdout: process.stdout,
	stderr: process.stderr,
});
