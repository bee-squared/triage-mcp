import { describe, expect, it } from "vitest";
import packageJson from "../../package.json" with { type: "json" };
import {
	DEFAULT_SERVER,
	diffToolNames,
	EXPECTED_TOOLS,
	execRunner,
	formatMcpSmokeReport,
	INSPECTOR,
	inspectorArgs,
	type Runner,
	type RunResult,
	runMcpSmoke,
	SMOKE_SCENARIO,
} from "../../scripts/mcp-smoke-check.js";
import { connect } from "../integration/harness.js";

// The Inspector itself isn't run here: `pnpm dlx` downloads it, and tests
// run offline. A fake runner answers each method as the real CLI would.

const ok = (value: unknown): RunResult => ({
	code: 0,
	stdout: JSON.stringify(value),
	stderr: "",
});

const tools = (names: readonly string[]) =>
	ok({ tools: names.map((name) => ({ name })) });

function fakeRunner(
	answers: Partial<Record<string, RunResult>> = {},
): Runner & { calls: string[][] } {
	const calls: string[][] = [];
	const defaults: Record<string, RunResult> = {
		"tools/list": tools(EXPECTED_TOOLS),
		"tools/call": ok({
			content: [],
			structuredContent: { scenario_id: SMOKE_SCENARIO },
		}),
		"prompts/list": ok({ prompts: [{ name: "triage_outage" }] }),
	};
	const run = async (command: string, args: readonly string[]) => {
		calls.push([command, ...args]);
		const method = args[args.indexOf("--method") + 1] ?? "";
		const answer = answers[method] ?? defaults[method];
		if (answer === undefined) throw new Error(`unexpected ${method}`);
		return answer;
	};
	return Object.assign(run, { calls });
}

describe("runMcpSmoke", () => {
	it("passes when the server lists the 8 tools, answers and lists the prompt", async () => {
		const run = fakeRunner();
		const report = await runMcpSmoke({ run });
		expect(report.ok).toBe(true);
		expect(report.checks.map((c) => [c.name, c.ok])).toEqual([
			["tools", true],
			["call", true],
			["prompt", true],
		]);
		expect(run.calls[0]).toEqual([
			"pnpm",
			"dlx",
			INSPECTOR,
			"--cli",
			"-e",
			`SCENARIO=${SMOKE_SCENARIO}`,
			"--method",
			"tools/list",
			"--",
			...DEFAULT_SERVER,
		]);
		expect(run.calls[1]?.slice(7, 10)).toEqual([
			"tools/call",
			"--tool-name",
			"get_service_health",
		]);
	});

	it("fails on a missing or an extra tool and names both", async () => {
		const names = [...EXPECTED_TOOLS.slice(1), "delete_everything"];
		const report = await runMcpSmoke({
			run: fakeRunner({ "tools/list": tools(names) }),
		});
		expect(report.ok).toBe(false);
		expect(report.checks[0]?.detail).toBe(
			"8 tools listed (expected 8): missing acknowledge_incident; unexpected delete_everything",
		);
	});

	it("stops after tools/list when the server doesn't start", async () => {
		const run = fakeRunner({
			"tools/list": {
				code: 1,
				stdout: "",
				stderr: '\nNode.js v26\n\n{"error":"Connection closed"}\n',
			},
		});
		const report = await runMcpSmoke({ run });
		expect(report.checks).toEqual([
			{
				name: "tools",
				ok: false,
				detail:
					'Inspector exited 1: Node.js v26 | {"error":"Connection closed"}',
			},
		]);
		expect(run.calls).toHaveLength(1);
	});

	it("fails the call check on a tool error or the wrong scenario", async () => {
		const toolError = await runMcpSmoke({
			run: fakeRunner({ "tools/call": ok({ isError: true, content: [] }) }),
		});
		expect(toolError.checks[1]).toMatchObject({
			ok: false,
			detail: "get_service_health returned a tool error",
		});
		const wrong = await runMcpSmoke({
			run: fakeRunner({
				"tools/call": ok({
					structuredContent: { scenario_id: "checkout-latency" },
				}),
			}),
		});
		expect(wrong.checks[1]).toMatchObject({ ok: false });
		expect(wrong.checks[1]?.detail).toContain('"checkout-latency"');
	});

	it("fails on output that isn't a JSON object, or a missing prompt", async () => {
		const report = await runMcpSmoke({
			run: fakeRunner({
				"tools/call": { code: 0, stdout: "[]", stderr: "" },
				"prompts/list": ok({ prompts: [] }),
			}),
		});
		expect(report.checks.slice(1)).toEqual([
			{
				name: "call",
				ok: false,
				detail:
					"get_service_health: Inspector printed something other than a JSON object",
			},
			{ name: "prompt", ok: false, detail: "triage_outage is not listed" },
		]);
		expect(formatMcpSmokeReport(report)).toMatch(/MCP smoke FAILED\.$/);
	});
});

describe("mcp-smoke pins", () => {
	it("uses the same Inspector version as `pnpm inspect`", () => {
		expect(packageJson.scripts.inspect).toContain(INSPECTOR);
	});

	it("expects exactly the tools the server registers", async () => {
		const harness = await connect();
		try {
			const { tools: listed } = await harness.client.listTools();
			expect(diffToolNames(listed.map((t) => t.name))).toBe("");
		} finally {
			await harness.close();
		}
	});

	it("execRunner returns exit codes and output without rejecting", async () => {
		const pass = await execRunner(process.execPath, [
			"-e",
			"console.log('hi')",
		]);
		expect(pass).toEqual({ code: 0, stdout: "hi\n", stderr: "" });
		const fail = await execRunner(process.execPath, [
			"-e",
			"console.error('boom'); process.exit(3)",
		]);
		expect(fail).toMatchObject({ code: 3, stderr: "boom\n" });
		const missing = await execRunner("no-such-command-xyz", []);
		expect(missing.code).toBe(1);
		expect(missing.stderr).toContain("ENOENT");
	});

	it("reports duplicate names", () => {
		expect(diffToolNames([...EXPECTED_TOOLS, "get_oncall"])).toBe(
			"duplicate names",
		);
	});

	it("passes the server command after --, so its flags reach the server", () => {
		const server = ["node", "-e", "import('./s.js')", "--method", "x"];
		expect(inspectorArgs(server, ["prompts/list"])).toEqual([
			"dlx",
			INSPECTOR,
			"--cli",
			"-e",
			`SCENARIO=${SMOKE_SCENARIO}`,
			"--method",
			"prompts/list",
			"--",
			...server,
		]);
	});
});
