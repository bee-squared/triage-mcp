import { execFile } from "node:child_process";

// Local MCP smoke check (`pnpm mcp-smoke`), the CI job of the same name
// (PRD "CI/CD": start the stdio server, list tools via MCP Inspector CLI,
// assert 8 tools). It drives the built server through the pinned Inspector
// CLI, a client this repo doesn't own, so it also catches what our own
// SDK-based tests can't: a broken build output or a handshake only our
// client accepts. Three checks:
//
//   tools     exactly the 8 MVP tools (PRD 6.2), by name
//   call      get_service_health answers for the scenario the server was given
//   prompt    triage_outage is listed

/** Same pin as the `inspect` script in package.json (a test keeps them equal). */
export const INSPECTOR = "@modelcontextprotocol/inspector@2.16.0";

/** The MVP's tools (PRD 6.2). Adding one needs a DECISIONS.md entry. */
export const EXPECTED_TOOLS = [
	"acknowledge_incident",
	"find_runbook",
	"get_incident",
	"get_oncall",
	"get_service_dependencies",
	"get_service_health",
	"list_recent_deploys",
	"search_incidents",
] as const;

/** Picked so the tool call proves the server read its environment. */
export const SMOKE_SCENARIO = "false-alarm";

export const DEFAULT_SERVER = ["node", "dist/src/transports/stdio.js"];

export interface RunResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

/** Runs a command and returns its exit code and output. Injectable for tests. */
export type Runner = (
	command: string,
	args: readonly string[],
) => Promise<RunResult>;

export interface SmokeCheck {
	readonly name: string;
	readonly ok: boolean;
	readonly detail: string;
}

export interface McpSmokeReport {
	readonly ok: boolean;
	readonly checks: readonly SmokeCheck[];
}

const INSPECTOR_TIMEOUT_MS = 120_000;

/** Runs a command with `execFile` (no shell), never rejecting. */
export const execRunner: Runner = (command, args) =>
	new Promise((resolve) => {
		execFile(
			command,
			[...args],
			{ timeout: INSPECTOR_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
			(error, stdout, stderr) => {
				const code =
					error === null ? 0 : typeof error.code === "number" ? error.code : 1;
				resolve({
					code,
					stdout,
					stderr: error !== null && stderr === "" ? error.message : stderr,
				});
			},
		);
	});

/**
 * `pnpm dlx <inspector> --cli` arguments for one method call. The
 * Inspector's own options come first and the server command after `--`, so
 * a server flag that shares a name with one of them (`-e`, `--method`)
 * reaches the server unchanged.
 */
export function inspectorArgs(
	server: readonly string[],
	method: readonly string[],
): string[] {
	return [
		"dlx",
		INSPECTOR,
		"--cli",
		"-e",
		`SCENARIO=${SMOKE_SCENARIO}`,
		"--method",
		...method,
		"--",
		...server,
	];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The last few lines of a command's stderr, for a failure detail. */
function tail(text: string): string {
	const lines = text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "")
		.slice(-3)
		.join(" | ");
	return lines === "" ? "" : `: ${lines}`;
}

/** Parses the Inspector's JSON output, or says why it couldn't. */
function parseJson(
	result: RunResult,
): { ok: true; value: Record<string, unknown> } | { ok: false; why: string } {
	if (result.code !== 0) {
		return {
			ok: false,
			why: `Inspector exited ${result.code}${tail(result.stderr)}`,
		};
	}
	try {
		const value: unknown = JSON.parse(result.stdout);
		if (isRecord(value)) return { ok: true, value };
	} catch {
		// Reported below.
	}
	return {
		ok: false,
		why: "Inspector printed something other than a JSON object",
	};
}

/** Compares listed tool names with the expected set; "" when they match. */
export function diffToolNames(names: readonly string[]): string {
	const expected = new Set<string>(EXPECTED_TOOLS);
	const listed = new Set(names);
	const missing = [...expected].filter((n) => !listed.has(n));
	const extra = [...listed].filter((n) => !expected.has(n));
	const duplicates = names.length !== listed.size;
	const parts = [
		missing.length > 0 ? `missing ${missing.join(", ")}` : "",
		extra.length > 0 ? `unexpected ${extra.join(", ")}` : "",
		duplicates ? "duplicate names" : "",
	].filter((p) => p !== "");
	return parts.join("; ");
}

export interface McpSmokeOptions {
	/** The command that starts the stdio server. */
	readonly server?: readonly string[];
	readonly run?: Runner;
}

export async function runMcpSmoke(
	options: McpSmokeOptions = {},
): Promise<McpSmokeReport> {
	const { server = DEFAULT_SERVER, run = execRunner } = options;
	const checks: SmokeCheck[] = [];
	const check = (name: string, ok: boolean, detail: string) => {
		checks.push({ name, ok, detail });
	};
	const inspect = async (...method: string[]) =>
		parseJson(await run("pnpm", inspectorArgs(server, method)));

	const list = await inspect("tools/list");
	if (!list.ok) {
		check("tools", false, list.why);
		// Nothing else can work if the server doesn't answer tools/list.
		return { ok: false, checks };
	}
	const tools = Array.isArray(list.value.tools) ? list.value.tools : [];
	const names = tools.flatMap((t) =>
		isRecord(t) && typeof t.name === "string" ? [t.name] : [],
	);
	const diff = diffToolNames(names);
	check(
		"tools",
		diff === "",
		diff === ""
			? `${names.length} tools listed, the 8 MVP tools`
			: `${names.length} tools listed (expected ${EXPECTED_TOOLS.length}): ${diff}`,
	);

	const call = await inspect("tools/call", "--tool-name", "get_service_health");
	if (!call.ok) {
		check("call", false, `get_service_health: ${call.why}`);
	} else {
		const content = call.value.structuredContent;
		const scenario = isRecord(content) ? content.scenario_id : undefined;
		check(
			"call",
			call.value.isError !== true && scenario === SMOKE_SCENARIO,
			call.value.isError === true
				? "get_service_health returned a tool error"
				: `get_service_health answered for scenario "${String(scenario)}" (expected "${SMOKE_SCENARIO}")`,
		);
	}

	const prompts = await inspect("prompts/list");
	if (!prompts.ok) {
		check("prompt", false, prompts.why);
	} else {
		const listed = Array.isArray(prompts.value.prompts)
			? prompts.value.prompts
			: [];
		const found = listed.some((p) => isRecord(p) && p.name === "triage_outage");
		check(
			"prompt",
			found,
			found ? "triage_outage listed" : "triage_outage is not listed",
		);
	}

	return { ok: checks.every((c) => c.ok), checks };
}

/** The report as plain text lines, readable without color. */
export function formatMcpSmokeReport(report: McpSmokeReport): string {
	const width = Math.max(...report.checks.map((c) => c.name.length), 0);
	const lines = report.checks.map(
		(c) => `${c.ok ? "PASS" : "FAIL"}  ${c.name.padEnd(width)}  ${c.detail}`,
	);
	lines.push("", report.ok ? "MCP smoke passed." : "MCP smoke FAILED.");
	return lines.join("\n");
}

export const MCP_SMOKE_USAGE = `Usage: pnpm mcp-smoke [-- <server command...>]

Starts the stdio server through the MCP Inspector CLI (${INSPECTOR}),
then checks that it lists exactly the 8 MVP tools, answers a
get_service_health call for SCENARIO=${SMOKE_SCENARIO}, and lists the
triage_outage prompt.

The server command defaults to \`${DEFAULT_SERVER.join(" ")}\`, so run
\`pnpm build\` first. To check the sources instead:

  pnpm mcp-smoke -- pnpm exec tsx src/transports/stdio.ts

Exit codes: 0 passed, 1 a check failed, 2 bad arguments or no build.`;
