import { existsSync } from "node:fs";
import {
	DEFAULT_SERVER,
	formatMcpSmokeReport,
	MCP_SMOKE_USAGE,
	runMcpSmoke,
} from "./mcp-smoke-check.js";

// `pnpm mcp-smoke [-- <server command...>]`: local MCP smoke check (see
// mcp-smoke-check.ts). Exit codes: 0 passed, 1 a check failed, 2 bad
// arguments or no build.

const argv = process.argv.slice(2);
// pnpm passes the `--` through; everything after it is the server command.
const dashes = argv.indexOf("--");
const own = dashes === -1 ? argv : argv.slice(0, dashes);
const server = dashes === -1 ? DEFAULT_SERVER : argv.slice(dashes + 1);

if (own.includes("--help") || own.includes("-h")) {
	process.stdout.write(`${MCP_SMOKE_USAGE}\n`);
} else if (own.length > 0 || server.length === 0) {
	process.stderr.write(
		`${own.length > 0 ? `Unknown arguments: ${own.join(" ")}` : "Give a server command after --."}\n\n${MCP_SMOKE_USAGE}\n`,
	);
	process.exitCode = 2;
} else if (dashes === -1 && !existsSync(DEFAULT_SERVER[1] ?? "")) {
	process.stderr.write(
		`${DEFAULT_SERVER[1]} doesn't exist: run \`pnpm build\` first.\n`,
	);
	process.exitCode = 2;
} else {
	const report = await runMcpSmoke({ server });
	process.stdout.write(`${formatMcpSmokeReport(report)}\n`);
	process.exitCode = report.ok ? 0 : 1;
}
