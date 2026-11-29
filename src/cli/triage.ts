import { main } from "./triage-cli.js";

// Entry point for `pnpm triage`. Loads .env.local and .env if they exist
// (a worktree copies both in), then hands over to `main`.

// loadEnvFile never overrides a variable that is already set, so the shell
// wins over .env.local, which wins over .env.
for (const file of [".env.local", ".env"]) {
	try {
		process.loadEnvFile(file);
	} catch (error) {
		// A missing file is fine: the key may come from the other one or the shell.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

process.exitCode = await main(process.argv.slice(2), {
	env: process.env,
	stdout: process.stdout,
	stderr: process.stderr,
});
