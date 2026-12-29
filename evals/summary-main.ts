import { main } from "./summary.js";

// Entry point for `pnpm eval:summary`; the logic is in summary.ts.

process.exitCode = await main(process.argv.slice(2), {
	stdout: process.stdout,
	stderr: process.stderr,
});
