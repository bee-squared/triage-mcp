import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { EVAL_ENV } from "../../evals/env.js";
import { recordSpend } from "../../evals/ledger.js";
import type { Report } from "../../evals/report.js";
import {
	main,
	parseRunArgs,
	type RunEvalite,
	type RunIo,
} from "../../evals/run.js";
import { FixtureError } from "../../src/domain/fixtures.js";

// `pnpm eval` with Evalite replaced by a fake that writes the sample JSON
// (test/fixtures/evalite-output.json): argument checks, the missing-key
// message (US-09), how options reach the workers, and the exit code.

const SAMPLE = join(
	import.meta.dirname,
	"..",
	"fixtures",
	"evalite-output.json",
);
const NOW = new Date("2026-12-01T09:00:00.000Z");

interface Harness {
	readonly io: RunIo;
	readonly env: Record<string, string | undefined>;
	readonly out: () => string;
	readonly err: () => string;
	readonly calls: Parameters<RunEvalite>[0][];
	readonly envSeen: Record<string, string | undefined>[];
}

async function harness(
	options: {
		env?: Record<string, string | undefined>;
		write?: (outputPath: string) => Promise<void>;
		loadCases?: RunIo["loadCases"];
	} = {},
): Promise<Harness> {
	const env = { ANTHROPIC_API_KEY: "test-key", ...options.env };
	let out = "";
	let err = "";
	const calls: Parameters<RunEvalite>[0][] = [];
	const envSeen: Record<string, string | undefined>[] = [];
	const write = options.write ?? ((path) => copyFile(SAMPLE, path));
	return {
		env,
		out: () => out,
		err: () => err,
		calls,
		envSeen,
		io: {
			env,
			stdout: { write: (t: string) => (out += t) },
			stderr: { write: (t: string) => (err += t) },
			now: () => NOW,
			traceRoot: await mkdtemp(join(tmpdir(), "eval-run-")),
			runEvalite: async (opts) => {
				calls.push(opts);
				envSeen.push({ ...env });
				await write(opts.outputPath);
			},
			...(options.loadCases ? { loadCases: options.loadCases } : {}),
		},
	};
}

describe("parseRunArgs", () => {
	it("defaults to every case on Sonnet 5.5, an 85% threshold and the $0.10 cap", () => {
		expect(parseRunArgs([], {})).toEqual({
			kind: "run",
			options: {
				filter: undefined,
				model: "claude-sonnet-5-5",
				threshold: 85,
				maxCostUsd: 0.1,
			},
		});
	});

	it("reads flags, and a lower spend limit from the environment", () => {
		expect(
			parseRunArgs(
				["--filter", "s1", "--model", "claude-haiku-5-5", "--threshold", "70"],
				{
					EVAL_MAX_COST_USD: "0.05",
				},
			),
		).toEqual({
			kind: "run",
			options: {
				filter: "s1",
				model: "claude-haiku-5-5",
				threshold: 70,
				maxCostUsd: 0.05,
			},
		});
		expect(
			parseRunArgs(["--max-cost", "0.02"], { EVAL_MAX_COST_USD: "0.05" }),
		).toMatchObject({
			options: { maxCostUsd: 0.02 },
		});
	});

	it("refuses any limit above the $0.10 cap, from a flag or the environment", () => {
		expect(parseRunArgs(["--max-cost", "5"], {})).toEqual({
			kind: "error",
			message: expect.stringMatching(
				/^--max-cost is \$5, above the \$0\.1 eval spend cap/,
			),
		});
		expect(parseRunArgs([], { EVAL_MAX_COST_USD: "5" })).toEqual({
			kind: "error",
			message: expect.stringMatching(
				/^EVAL_MAX_COST_USD is \$5, above the \$0\.1 eval spend cap/,
			),
		});
	});

	it("rejects bad values with a message", () => {
		expect(parseRunArgs(["--model", "gpt-9"], {})).toMatchObject({
			kind: "error",
			message: expect.stringContaining("claude-sonnet-5-5"),
		});
		expect(parseRunArgs(["--threshold", "120"], {})).toMatchObject({
			kind: "error",
		});
		expect(parseRunArgs(["--max-cost", "0"], {})).toMatchObject({
			kind: "error",
			message: expect.stringContaining("--max-cost"),
		});
		expect(parseRunArgs(["s1"], {})).toMatchObject({ kind: "error" });
	});

	it("rejects a blank --threshold but accepts an explicit 0", () => {
		// Number("") is 0, which would pass every run.
		for (const blank of ["", "  "]) {
			expect(parseRunArgs(["--threshold", blank], {})).toMatchObject({
				kind: "error",
				message: expect.stringContaining("--threshold"),
			});
		}
		expect(parseRunArgs(["--threshold", "0"], {})).toMatchObject({
			kind: "run",
			options: { threshold: 0 },
		});
	});

	it("rejects a blank --max-cost, but a blank EVAL_MAX_COST_USD means the default", () => {
		for (const blank of ["", "  "]) {
			expect(parseRunArgs(["--max-cost", blank], {})).toMatchObject({
				kind: "error",
				message: expect.stringContaining("--max-cost"),
			});
		}
		expect(parseRunArgs([], { EVAL_MAX_COST_USD: "" })).toMatchObject({
			kind: "run",
			options: { maxCostUsd: 0.1 },
		});
	});
});

describe("main", () => {
	it("prints help and exits 0 without running anything", async () => {
		const h = await harness();
		expect(await main(["--help"], h.io)).toBe(0);
		expect(h.out()).toContain("Usage: pnpm eval");
		expect(h.calls).toHaveLength(0);
	});

	it("exits 2 on bad arguments", async () => {
		const h = await harness();
		expect(await main(["--model", "nope"], h.io)).toBe(2);
		expect(h.err()).toContain('Unknown model "nope"');
		expect(h.calls).toHaveLength(0);
	});

	it("says how to set the key and exits 1 before starting Evalite (US-09)", async () => {
		const h = await harness({ env: { ANTHROPIC_API_KEY: "" } });
		expect(await main([], h.io)).toBe(1);
		expect(h.err()).toContain("ANTHROPIC_API_KEY is not set.");
		expect(h.err()).toContain(".env.example");
		expect(h.calls).toHaveLength(0);
	});

	it("names the case IDs when a filter matches nothing", async () => {
		const h = await harness();
		expect(await main(["--filter", "s1,s9-nope"], h.io)).toBe(2);
		expect(h.err()).toContain('No case matches "s9-nope".');
		expect(h.err()).toContain("s1-checkout-slow");
		expect(h.calls).toHaveLength(0);
	});

	it("stops on invalid cases before spending anything (FR-34)", async () => {
		const h = await harness({
			loadCases: () => {
				throw new FixtureError([
					{
						file: "evals/cases/false-alarm.json",
						path: "[0].id",
						message: "bad",
					},
				]);
			},
		});
		expect(await main([], h.io)).toBe(1);
		expect(h.err()).toContain("The eval cases are invalid");
		expect(h.err()).toContain("evals/cases/false-alarm.json");
		expect(h.calls).toHaveLength(0);
	});

	it("passes options to the workers and runs Evalite once with no threshold of its own", async () => {
		const h = await harness({ env: { [EVAL_ENV.filter]: "stale" } });
		await main(
			[
				"--filter",
				"s1,s3",
				"--model",
				"claude-haiku-5-5",
				"--max-cost",
				"0.05",
			],
			h.io,
		);
		const runDir = join(h.io.traceRoot ?? "", "2026-12-01T09-00-00-000Z");
		expect(h.calls).toEqual([
			{
				mode: "run-once",
				outputPath: join(runDir, "evalite.json"),
				scoreThreshold: 0,
				hideTable: true,
				disableServer: true,
			},
		]);
		expect(h.envSeen[0]).toMatchObject({
			[EVAL_ENV.runDir]: runDir,
			[EVAL_ENV.model]: "claude-haiku-5-5",
			[EVAL_ENV.filter]: "s1,s3",
			[EVAL_ENV.maxCost]: "0.05",
		});
		expect(h.err()).toContain(
			"Running 6 cases on claude-haiku-5-5 (spend limit $0.05)",
		);
	});

	it("clears a filter left in the environment when none is given", async () => {
		const h = await harness({ env: { [EVAL_ENV.filter]: "s1" } });
		await main([], h.io);
		expect(h.envSeen[0]).not.toHaveProperty(EVAL_ENV.filter);
	});

	it("prints the scorecard, writes report.json and exits 1 when the run fails", async () => {
		const h = await harness();
		expect(await main([], h.io)).toBe(1);
		expect(h.out()).toContain(
			"Eval scorecard: claude-sonnet-5-5 (judge claude-sonnet-5-5), 3 cases x 3 trials",
		);
		expect(h.out()).toContain("The spend limit stopped 3 trials from running.");
		const reportPath = join(
			h.io.traceRoot ?? "",
			"2026-12-01T09-00-00-000Z",
			"report.json",
		);
		expect(h.out()).toContain(`Report: ${reportPath}`);
		const report = JSON.parse(await readFile(reportPath, "utf8")) as Report;
		expect(report.passed_cases).toBe(2);
		expect(report.spend_limit_hit).toBe(true);
	});

	it("reports cost from the trials when no ledger exists", async () => {
		const h = await harness();
		await main([], h.io);
		expect(h.out()).toContain("Cost     $0.0360 over 9 trials");
	});

	it("reports cost from the spend ledger, which counts stopped trials too", async () => {
		const h = await harness({
			write: async (path) => {
				await copyFile(SAMPLE, path);
				// A trial the cap stopped partway billed a request the sample's
				// outputs don't show.
				await recordSpend(join(dirname(path), "spend.jsonl"), {
					case_id: "s1-checkout-slow",
					model: "claude-sonnet-5-5",
					cost_usd: 0.0425,
				});
			},
		});
		await main([], h.io);
		expect(h.out()).toContain("Cost     $0.0425 over 9 trials");
	});

	it("keeps the ledger's priced subtotal and counts its unpriced requests", async () => {
		const h = await harness({
			write: async (path) => {
				await copyFile(SAMPLE, path);
				const ledger = join(dirname(path), "spend.jsonl");
				const base = {
					case_id: "s1-checkout-slow",
					model: "claude-sonnet-5-5",
				};
				await recordSpend(ledger, { ...base, cost_usd: 0.0425 });
				await recordSpend(ledger, { ...base, cost_usd: null });
			},
		});
		await main([], h.io);
		expect(h.out()).toContain(
			"Cost     $0.0425 (plus 1 request that couldn't be priced) over 9 trials",
		);
		const report = JSON.parse(
			await readFile(
				join(h.env[EVAL_ENV.runDir] as string, "report.json"),
				"utf8",
			),
		) as Report;
		expect(report.cost_usd).toBeCloseTo(0.0425);
		expect(report.unpriced_requests).toBe(1);
	});

	it("exits 0 when the run passes", async () => {
		const h = await harness({
			write: async (path) => {
				const json = JSON.parse(await readFile(SAMPLE, "utf8")) as {
					suites: { name: string }[];
				};
				json.suites = json.suites.filter((s) => !s.name.startsWith("S4"));
				await writeFile(path, JSON.stringify(json), "utf8");
			},
		});
		expect(await main([], h.io)).toBe(0);
		expect(h.out()).toMatch(/\nPASS\n/);
	});

	it("exits 1 with a message when Evalite wrote no results", async () => {
		const h = await harness({ write: async () => {} });
		expect(await main([], h.io)).toBe(1);
		expect(h.err()).toContain("Evalite wrote no results");
	});
});
