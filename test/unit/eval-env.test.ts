import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_MAX_COST_USD,
	EVAL_ENV,
	ensureRunDir,
	filterCases,
	MAX_COST_CEILING_USD,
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
	it("defaults to the user's $0.10 cap", () => {
		expect(MAX_COST_CEILING_USD).toBe(0.1);
		expect(DEFAULT_MAX_COST_USD).toBe(MAX_COST_CEILING_USD);
		expect(parseMaxCost(undefined)).toBe(0.1);
		expect(parseMaxCost("  ")).toBe(0.1);
	});

	it("accepts positive values up to the cap", () => {
		expect(parseMaxCost("0.05")).toBe(0.05);
		expect(parseMaxCost("0.10")).toBe(0.1);
	});

	it("never lets a value raise the cap, even an old $5 from a .env file", () => {
		for (const above of ["5", "0.11", "2.5"]) {
			const result = parseMaxCost(above);
			expect(result).toEqual({
				error: expect.stringContaining("above the $0.1 eval spend cap"),
			});
		}
		expect(parseMaxCost("5", "--max-cost")).toEqual({
			error: expect.stringMatching(
				/^--max-cost is \$5, .*MAX_COST_CEILING_USD/,
			),
		});
	});

	it("rejects values that aren't positive numbers", () => {
		for (const bad of ["0", "-1", "five", "Infinity"]) {
			expect(parseMaxCost(bad)).toEqual({
				error: expect.stringContaining(
					`${EVAL_ENV.maxCost} must be a positive number`,
				),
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

	const entry = (cost_usd: number | null) => ({
		case_id: "a",
		model: "claude-sonnet-5-5",
		cost_usd,
	});

	it("sums recorded request costs", async () => {
		const path = await freshLedger();
		await recordSpend(path, entry(0.025));
		await recordSpend(path, entry(0.05));
		expect(await readSpend(path)).toBeCloseTo(0.075);
		const lines = (await readFile(path, "utf8")).trim().split("\n");
		expect(lines).toHaveLength(2);
	});

	it("fails closed on an unpriced request", async () => {
		const path = await freshLedger();
		await recordSpend(path, entry(0.01));
		await recordSpend(path, entry(null));
		expect(await readSpend(path)).toBe(Infinity);
		const error = await assertUnderLimit(path, 0.1).catch((e: unknown) => e);
		expect((error as Error).message).toContain("couldn't be priced");
	});

	it("allows requests below the limit and stops them at it", async () => {
		const path = await freshLedger();
		await recordSpend(path, entry(0.04));
		await expect(assertUnderLimit(path, 0.05)).resolves.toBeUndefined();
		await recordSpend(path, entry(0.01));
		const error = await assertUnderLimit(path, 0.05).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SpendLimitError);
		expect((error as SpendLimitError).name).toBe("SpendLimitError");
		expect((error as Error).message).toBe(
			"Spend limit reached: $0.0500 spent of the $0.05 limit, so this trial made no further API calls.",
		);
	});

	it("fails closed on a corrupt ledger", async () => {
		const path = await freshLedger();
		await writeFile(path, '{"cost_usd":0.1}\nnot json\n', "utf8");
		await expect(readSpend(path)).rejects.toThrow(/line 2 is not valid JSON/);
	});
});
