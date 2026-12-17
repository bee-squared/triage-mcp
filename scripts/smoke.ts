import {
	formatReport,
	parseSmokeArgs,
	runSmoke,
	USAGE,
} from "./smoke-check.js";

// `pnpm smoke <url>`: post-deploy smoke check (see smoke-check.ts). Exit
// codes: 0 passed, 1 a check failed, 2 bad arguments.

const args = parseSmokeArgs(process.argv.slice(2));
if (args.kind === "help") {
	process.stdout.write(`${USAGE}\n`);
} else if (args.kind === "error") {
	process.stderr.write(`${args.message}\n\n${USAGE}\n`);
	process.exitCode = 2;
} else {
	const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET?.trim();
	const report = await runSmoke({
		baseUrl: args.baseUrl,
		rps: args.rps,
		seconds: args.seconds,
		headers: bypass ? { "x-vercel-protection-bypass": bypass } : {},
	});
	process.stdout.write(`${formatReport(report)}\n`);
	process.exitCode = report.ok ? 0 : 1;
}
