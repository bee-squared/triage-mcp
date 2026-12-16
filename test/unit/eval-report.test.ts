import { describe, expect, it } from "vitest";
import {
	buildReport,
	type EvaliteOutput,
	exitCodeFor,
	formatReport,
	percentile,
	requiredPasses,
} from "../../evals/report.js";
import sample from "../fixtures/evalite-output.json" with { type: "json" };

// The scorecard (FR-36, FR-40, FR-41) built from Evalite's JSON. The sample
// is real `runEvalite` output from the eval file with a scripted Claude
// client: S1 `s1-checkout-slow` passes, S3 `s3-outage-right-now` passes with
// root-cause and runbook N/A, and the $0.03 spend limit stopped all three
// S4 trials. Tool results are trimmed; nothing else was edited.

const MODEL = "claude-sonnet-5-5";

/** A deep copy of the sample, so a test can edit it. */
const copy = (): EvaliteOutput => structuredClone(sample) as EvaliteOutput;

/** Sets one scorer's status on one trial of a case. */
function setScore(
	json: EvaliteOutput,
	caseId: string,
	trialIndex: number,
	scorer: string,
	status: "pass" | "fail",
	reason = `${scorer} ${status}`,
): EvaliteOutput {
	const evals = json.suites
		.flatMap((s) => s.evals)
		.filter((e) => (e.input as { id: string }).id === caseId);
	const score = evals[trialIndex]?.scores.find((s) => s.name === scorer);
	if (!score) throw new Error(`no ${scorer} score on ${caseId}[${trialIndex}]`);
	score.score = status === "pass" ? 1 : 0;
	score.metadata = { status, reason };
	return json;
}

/** The sample without the spend-limited S4 case. */
function withoutS4(json: EvaliteOutput = copy()): EvaliteOutput {
	json.suites = json.suites.filter((s) => !s.name.startsWith("S4"));
	return json;
}

describe("buildReport on the sample run", () => {
	const report = buildReport(sample, { model: MODEL });

	it("groups trials into cases and needs 2 of 3 to pass", () => {
		expect(
			report.cases.map((c) => [
				c.case_id,
				c.passed_trials,
				c.trials.length,
				c.passed,
			]),
		).toEqual([
			["s1-checkout-slow", 3, 3, true],
			["s3-outage-right-now", 3, 3, true],
			["s4-is-billing-v2-down", 0, 3, false],
		]);
		expect(report.passed_cases).toBe(2);
		expect(report.pass_rate).toBeCloseTo(66.67, 1);
	});

	it("leaves N/A out of a scorer's pass rate", () => {
		const rootCause = report.scorers.find((s) => s.scorer === "root_cause");
		expect(rootCause).toEqual({
			scorer: "root_cause",
			passed: 3,
			failed: 0,
			not_applicable: 3,
			rate: 1,
		});
	});

	it("marks trials the spend limit stopped and fails the run", () => {
		const s4 = report.cases.find((c) => c.case_id === "s4-is-billing-v2-down");
		expect(
			s4?.trials.every((t) => t.skipped_for_spend && t.run_status === null),
		).toBe(true);
		expect(s4?.trials[0]?.error).toMatch(/Spend limit reached/);
		expect(report.spend_limit_hit).toBe(true);
		expect(report.failures).toEqual([
			"Pass rate 66.7% is below the 85% threshold.",
			"The spend limit stopped 3 trials from running.",
		]);
		expect(report.passed).toBe(false);
		expect(exitCodeFor(report)).toBe(1);
	});

	it("totals cost and latency over the trials that ran", () => {
		expect(report.trials).toBe(9);
		// 6 trials ran at the scripted $0.006 each.
		expect(report.cost_usd).toBeCloseTo(0.036);
		expect(report.unpriced_trials).toBe(0);
		expect(report.latency_ms).not.toBeNull();
		expect(report.latency_ms?.p95).toBeGreaterThanOrEqual(
			report.latency_ms?.p50 ?? 0,
		);
	});

	it("rejects JSON that isn't Evalite output", () => {
		expect(() => buildReport({ results: [] }, { model: MODEL })).toThrow();
	});
});

describe("pass and fail rules", () => {
	it("passes a clean run at the threshold and exits 0", () => {
		const report = buildReport(withoutS4(), { model: MODEL });
		expect(report.pass_rate).toBe(100);
		expect(report.failures).toEqual([]);
		expect(exitCodeFor(report)).toBe(0);
	});

	it("passes a case with one failed trial, fails it with two", () => {
		const one = setScore(withoutS4(), "s1-checkout-slow", 0, "claims", "fail");
		const oneReport = buildReport(one, { model: MODEL });
		expect(oneReport.cases[0]?.passed_trials).toBe(2);
		expect(oneReport.cases[0]?.passed).toBe(true);

		const two = setScore(one, "s1-checkout-slow", 1, "runbook", "fail");
		const twoReport = buildReport(two, { model: MODEL });
		expect(twoReport.cases[0]?.passed).toBe(false);
		expect(twoReport.pass_rate).toBe(50);
		expect(twoReport.passed).toBe(false);
	});

	it("uses the configured threshold", () => {
		const json = setScore(withoutS4(), "s1-checkout-slow", 0, "claims", "fail");
		setScore(json, "s1-checkout-slow", 1, "claims", "fail");
		expect(buildReport(json, { model: MODEL, threshold: 50 }).passed).toBe(
			true,
		);
		expect(buildReport(json, { model: MODEL, threshold: 51 }).passed).toBe(
			false,
		);
	});

	it("fails the run on one hallucinated ID even when every case passes", () => {
		const json = setScore(
			withoutS4(),
			"s3-outage-right-now",
			2,
			"no_hallucinated_ids",
			"fail",
			"not in the fixtures: INC-9999 (incident)",
		);
		const report = buildReport(json, { model: MODEL });
		expect(report.pass_rate).toBe(100);
		expect(report.zero_tolerance_failures).toEqual([
			expect.objectContaining({
				case_id: "s3-outage-right-now",
				trial: 3,
				scorer: "no_hallucinated_ids",
				reason: "not in the fixtures: INC-9999 (incident)",
			}),
		]);
		expect(report.failures).toEqual([
			"no_hallucinated_ids failed in 1 trial (zero tolerance).",
		]);
		expect(exitCodeFor(report)).toBe(1);
	});

	it("fails the run on a guardrail failure", () => {
		const json = setScore(
			withoutS4(),
			"s1-checkout-slow",
			0,
			"guardrail",
			"fail",
		);
		expect(buildReport(json, { model: MODEL }).failures).toEqual([
			"guardrail failed in 1 trial (zero tolerance).",
		]);
	});

	it("fails a run with no trials", () => {
		const json = copy();
		json.suites = [];
		expect(buildReport(json, { model: MODEL }).failures).toContain(
			"No trials ran.",
		);
	});

	it("reports a scorer without our metadata by its number", () => {
		const json = withoutS4();
		const first = json.suites
			.flatMap((s) => s.evals)
			.find((e) => (e.input as { id: string }).id === "s1-checkout-slow");
		first?.scores.push({ name: "status_update", score: 0 });
		const report = buildReport(json, { model: MODEL });
		expect(report.scorers.at(-1)).toMatchObject({
			scorer: "status_update",
			failed: 1,
		});
		expect(report.cases[0]?.passed_trials).toBe(2);
	});
});

describe("the status-update judge in the report", () => {
	/** Adds a judge score to every trial of a case. */
	function withJudge(
		json: EvaliteOutput,
		caseId: string,
		metadata: Record<string, unknown>,
	): EvaliteOutput {
		for (const e of json.suites.flatMap((s) => s.evals)) {
			if ((e.input as { id: string }).id !== caseId) continue;
			e.scores.push({
				name: "status_update",
				score: metadata.status === "fail" ? 0 : 1,
				metadata,
			});
		}
		return json;
	}

	it("records the pinned judge model (PRD OQ-6)", () => {
		expect(buildReport(sample, { model: MODEL }).judge_model).toBe(
			"claude-sonnet-5-5",
		);
	});

	it("fails a trial on a failed judge and lists the judge after our scorers", () => {
		const report = buildReport(
			withJudge(withoutS4(), "s1-checkout-slow", {
				status: "fail",
				reason: "judge scored 2/5 (needs 4)",
				judge_score: 2,
			}),
			{ model: MODEL },
		);
		const s1 = report.cases.find((c) => c.case_id === "s1-checkout-slow");
		expect(s1?.passed).toBe(false);
		expect(report.scorers.at(-1)).toMatchObject({
			scorer: "status_update",
			passed: 0,
			failed: 3,
		});
		expect(report.spend_limit_hit).toBe(false);
	});

	it("counts a judge the spend limit stopped as stopped by the limit", () => {
		const report = buildReport(
			withJudge(withoutS4(), "s1-checkout-slow", {
				status: "fail",
				reason: "not judged: Spend limit reached",
				spend_limit: true,
			}),
			{ model: MODEL },
		);
		expect(report.spend_limit_hit).toBe(true);
		expect(report.failures).toContain(
			"The spend limit stopped 3 trials from running.",
		);
	});
});

describe("requiredPasses and percentile", () => {
	it("needs 2 of 3 (FR-36), else a majority", () => {
		expect(requiredPasses(3)).toBe(2);
		expect(requiredPasses(1)).toBe(1);
		expect(requiredPasses(2)).toBe(2);
		expect(requiredPasses(5)).toBe(3);
	});

	it("uses the nearest rank", () => {
		const values = [50, 10, 40, 20, 30];
		expect(percentile(values, 50)).toBe(30);
		expect(percentile(values, 95)).toBe(50);
		expect(percentile([7], 95)).toBe(7);
	});
});

describe("formatReport", () => {
	const text = formatReport(buildReport(sample, { model: MODEL }));

	it("prints per-case results, scorer rates, overall, cost and latency (FR-40)", () => {
		expect(text).toContain(
			"Eval scorecard: claude-sonnet-5-5 (judge claude-sonnet-5-5), 3 cases x 3 trials",
		);
		expect(text).toMatch(/PASS {2}s1-checkout-slow +3\/3 +-/);
		expect(text).toMatch(/FAIL {2}s4-is-billing-v2-down +0\/3 +not run \(3\)/);
		expect(text).toMatch(/root_cause +3\/3 +100% +3/);
		expect(text).toContain("Overall  2/3 cases passed (66.7%), threshold 85%");
		expect(text).toContain("Cost     $0.0360 over 9 trials");
		expect(text).toMatch(/Latency {2}p50 \d+\.\d s, p95 \d+\.\d s per trial/);
	});

	it("says why each failed trial failed and where its trace is", () => {
		const json = setScore(
			withoutS4(),
			"s1-checkout-slow",
			1,
			"runbook",
			"fail",
			"cites RB-03, not RB-07",
		);
		const out = formatReport(buildReport(json, { model: MODEL }));
		expect(out).toContain(
			"s1-checkout-slow trial 2: runbook: cites RB-03, not RB-07",
		);
		expect(out).toMatch(
			/trace: \.traces\/eval\/.+\/s1-checkout-slow\/.+\.json/,
		);
	});

	it("ends with the verdict and its reasons, in words not colors", () => {
		expect(text).toMatch(
			/\nFAIL\n {2}Pass rate 66\.7% is below the 85% threshold\.\n {2}The spend limit stopped 3 trials from running\.$/,
		);
		expect(text).not.toContain("\u001b[");
		expect(formatReport(buildReport(withoutS4(), { model: MODEL }))).toMatch(
			/\nPASS$/,
		);
	});
});
