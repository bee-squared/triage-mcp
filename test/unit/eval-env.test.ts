import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_MAX_COST_USD,
	EVAL_ENV,
	ensureRunDir,
	filterCases,
	matchesTerm,
	parseMaxCost,
	runDirFor,
	unmatchedTerms,
} from "../../evals/env.js";
import {
	assertUnderLimit,
	ledgerPath,
	readSpend,
	recordSpend,
	SpendLimitError,
} from "../../evals/ledger.js";

// The runner's plumbing: how `--filter` selects cases, how options reach
// Evalite's workers, and the spend ledger they share.

const cases = [
	{ id: "s1-checkout-slow" },
	{ id: "s1-who-to-page" },
	{ id: "s3-outage-right-now" },
	{ id: "s4-is-billing-v2-down" },
];

describe("filterCases", () => {
	it("selects every case without a filter", () => {
		expect(filterCases(cases, undefined)).toEqual(cases);
		expect(filterCases(cases, " , ")).toEqual(cases);
	});

	it("selects a scenario by its prefix", () => {
		expect(filterCases(cases, "s1").map((c) => c.id)).toEqual([
			"s1-checkout-slow",
			"s1-who-to-page",
		]);
	});

	it("selects whole IDs and comma-separated lists, ignoring case and spaces", () => {
		expect(
			filterCases(cases, " S3-outage-right-now, s4 ").map((c) => c.id),
		).toEqual(["s3-outage-right-now", "s4-is-billing-v2-down"]);
	});

	it("only matches prefixes that end at a hyphen", () => {
		expect(matchesTerm("s1-checkout-slow", "s1-checkout")).toBe(true);
		expect(matchesTerm("s1-checkout-slow", "s1-check")).toBe(false);
		expect(matchesTerm("s1-checkout-slow", "s")).toBe(false);
	});

	it("reports terms that match nothing", () => {
		expect(unmatchedTerms(cases, "s1, s9, s1-check")).toEqual([
			"s9",
			"s1-check",
		]);
		expect(unmatchedTerms(cases, undefined)).toEqual([]);
	});
});

describe("parseMaxCost", () => {
	it("defaults to the PRD's $5", () => {
		expect(parseMaxCost(undefined)).toBe(DEFAULT_MAX_COST_USD);
		expect(parseMaxCost("  ")).toBe(5);
	});

	it("accepts positive numbers and rejects the rest", () => {
		expect(parseMaxCost("2.5")).toBe(2.5);
		for (const bad of ["0", "-1", "five", "Infinity"]) {
			expect(parseMaxCost(bad)).toEqual({
				error: expect.stringContaining(EVAL_ENV.maxCost),
			});
		}
	});
});

describe("ensureRunDir", () => {
	const now = new Date("2026-12-01T10:20:30.456Z");

	it("names a fresh run directory after the start time", () => {
		const env: Record<string, string | undefined> = {};
		expect(ensureRunDir(env, now)).toBe(
			join(".traces", "eval", "2026-12-01T10-20-30-456Z"),
		);
		expect(env[EVAL_ENV.runDir]).toBe(runDirFor(now));
	});

	it("keeps a directory the runner already chose", () => {
		const env = { [EVAL_ENV.runDir]: "chosen" };
		expect(ensureRunDir(env, now)).toBe("chosen");
		expect(env[EVAL_ENV.runDir]).toBe("chosen");
	});
});

describe("spend ledger", () => {
	const freshLedger = async () =>
		ledgerPath(await mkdtemp(join(tmpdir(), "eval-ledger-")));

	it("starts at zero when nothing has been recorded", async () => {
		expect(await readSpend(await freshLedger())).toBe(0);
	});

	it("sums recorded costs, counting unpriced trials as zero", async () => {
		const path = await freshLedger();
		await recordSpend(path, { case_id: "a", run_id: "1", cost_usd: 0.25 });
		await recordSpend(path, { case_id: "a", run_id: "2", cost_usd: null });
		await recordSpend(path, { case_id: "b", run_id: "3", cost_usd: 0.5 });
		expect(await readSpend(path)).toBeCloseTo(0.75);
		const lines = (await readFile(path, "utf8")).trim().split("\n");
		expect(lines).toHaveLength(3);
	});

	it("lets trials start below the limit and stops them at it", async () => {
		const path = await freshLedger();
		await recordSpend(path, { case_id: "a", run_id: "1", cost_usd: 0.4 });
		await expect(assertUnderLimit(path, 0.5)).resolves.toBeUndefined();
		await recordSpend(path, { case_id: "a", run_id: "2", cost_usd: 0.1 });
		const error = await assertUnderLimit(path, 0.5).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SpendLimitError);
		expect((error as SpendLimitError).name).toBe("SpendLimitError");
		expect((error as Error).message).toMatch(
			/\$0\.5000 spent of the \$0\.5 limit.*--max-cost/,
		);
	});

	it("fails closed on a corrupt ledger", async () => {
		const path = await freshLedger();
		await writeFile(path, '{"cost_usd":0.1}\nnot json\n', "utf8");
		await expect(readSpend(path)).rejects.toThrow(/line 2 is not valid JSON/);
	});
});
