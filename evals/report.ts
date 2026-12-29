import { z } from "zod";
import { SCORER_NAMES, ZERO_TOLERANCE_SCORERS } from "./scorers/index.js";
import { JUDGE_MODEL } from "./scorers/judge.js";

// Turns Evalite's JSON output into the eval scorecard (FR-36, FR-40, FR-41).
// Evalite averages scores, which can't express "pass at 2 of 3 trials",
// "N/A doesn't count" or "one hallucinated ID fails the run", so Evalite
// runs with a score threshold of 0 and this module alone decides pass or
// fail. It reads only the JSON, so tests feed it sample files.

/** FR-41: the default overall pass-rate threshold, in percent. */
export const DEFAULT_THRESHOLD = 85;

/** FR-36: trials per case, and how many must pass. */
export const TRIALS_PER_CASE = 3;
export const PASSES_REQUIRED = 2;

// ---------- Evalite's JSON output (`--outputPath`, 1.0.0-beta.16) ----------
// Only the fields the report reads. Unknown fields are ignored, so a new
// Evalite field doesn't break the report; a missing one does, loudly.

const ScoreJsonSchema = z.object({
	name: z.string(),
	score: z.number().nullable(),
	metadata: z.unknown().optional(),
});

const EvalJsonSchema = z.object({
	duration: z.number(),
	input: z.unknown(),
	output: z.unknown(),
	status: z.enum(["success", "fail", "running"]),
	scores: z.array(ScoreJsonSchema),
});

export const EvaliteOutputSchema = z.object({
	run: z.object({
		id: z.union([z.number(), z.string()]),
		createdAt: z.string(),
	}),
	suites: z.array(
		z.object({
			name: z.string(),
			evals: z.array(EvalJsonSchema),
		}),
	),
});
export type EvaliteOutput = z.infer<typeof EvaliteOutputSchema>;

// What our task and scorers put into that JSON (evals/task.ts).
const TrialInputJsonSchema = z.object({
	id: z.string(),
	scenario_id: z.string(),
});

const TrialOutputJsonSchema = z.object({
	status: z.string(),
	stop_message: z.string().nullable(),
	cost_usd: z.number().nullable(),
	latency_ms: z.number(),
	trace_path: z.string().nullable(),
});

const ScoreMetadataSchema = z.object({
	status: z.enum(["pass", "fail", "n/a"]),
	reason: z.string(),
	/** Set by the judge when the spend guard refused its request. */
	spend_limit: z.boolean().optional(),
});

/** How Evalite serializes an error thrown by the task. */
const TaskErrorSchema = z.object({ name: z.string(), message: z.string() });

// ---------- The report ----------

export interface TrialScore {
	readonly scorer: string;
	readonly status: "pass" | "fail" | "n/a";
	readonly reason: string;
}

export interface TrialResult {
	readonly case_id: string;
	readonly scenario_id: string;
	/** 1-based, in the order Evalite stored the trials. */
	readonly trial: number;
	readonly passed: boolean;
	/** Agent run status (`answered`, `tool_cap`, ...), or null if the task threw. */
	readonly run_status: string | null;
	/** Why the agent stopped without an answer, from the trace. */
	readonly stop_message: string | null;
	/** Why the task threw, when it did (spend limit, crash). */
	readonly error: string | null;
	/** The spend limit stopped the trial, or its judge, from running. */
	readonly skipped_for_spend: boolean;
	readonly scores: readonly TrialScore[];
	readonly cost_usd: number | null;
	readonly latency_ms: number | null;
	readonly trace_path: string | null;
}

export interface CaseResult {
	readonly case_id: string;
	readonly scenario_id: string;
	readonly trials: readonly TrialResult[];
	readonly passed_trials: number;
	readonly required_passes: number;
	readonly passed: boolean;
}

export interface ScorerRate {
	readonly scorer: string;
	readonly passed: number;
	readonly failed: number;
	readonly not_applicable: number;
	/** passed / (passed + failed), or null when it never applied. */
	readonly rate: number | null;
}

export interface Report {
	readonly model: string;
	/** The pinned status-update judge (PRD OQ-6), recorded in every report. */
	readonly judge_model: string;
	readonly threshold: number;
	readonly cases: readonly CaseResult[];
	readonly scorers: readonly ScorerRate[];
	readonly passed_cases: number;
	/** Percent of cases passed, 0 to 100. */
	readonly pass_rate: number;
	readonly trials: number;
	/**
	 * What the run spent. From the spend ledger when the runner passes it,
	 * since the ledger also counts trials the cap stopped partway; otherwise
	 * the sum of the trials' own costs.
	 */
	readonly cost_usd: number;
	/** Trials whose cost couldn't be priced; excluded from `cost_usd`. */
	readonly unpriced_trials: number;
	/**
	 * API requests the ledger couldn't price; excluded from `cost_usd`, so
	 * the real spend is higher. 0 without a ledger.
	 */
	readonly unpriced_requests: number;
	/** Per-trial agent latency, nearest-rank percentiles. Null with no runs. */
	readonly latency_ms: { readonly p50: number; readonly p95: number } | null;
	readonly zero_tolerance_failures: readonly {
		readonly case_id: string;
		readonly trial: number;
		readonly scorer: string;
		readonly reason: string;
		readonly trace_path: string | null;
	}[];
	readonly spend_limit_hit: boolean;
	/** Why the run failed; empty when it passed. */
	readonly failures: readonly string[];
	readonly passed: boolean;
}

export interface ReportOptions {
	readonly model: string;
	readonly threshold?: number;
	/** The spend ledger's priced total for the run (evals/ledger.ts). */
	readonly ledgerSpendUsd?: number;
	/** Requests in the ledger that couldn't be priced. */
	readonly ledgerUnpricedRequests?: number;
}

/** Trials a case needs to pass: 2 of 3, or a majority of a different count. */
export function requiredPasses(trials: number): number {
	if (trials === TRIALS_PER_CASE) return PASSES_REQUIRED;
	return Math.floor(trials / 2) + 1;
}

/** Nearest-rank percentile of a non-empty list. */
export function percentile(values: readonly number[], p: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
	return sorted[Math.min(rank, sorted.length) - 1] ?? 0;
}

function toTrial(
	evalJson: z.infer<typeof EvalJsonSchema>,
	trial: number,
	caseId: string,
	scenarioId: string,
): TrialResult {
	const output = TrialOutputJsonSchema.safeParse(evalJson.output);
	if (!output.success) {
		// The task threw before returning a trial (Evalite stores the error
		// as the output), or returned something we don't recognize.
		const thrown = TaskErrorSchema.safeParse(evalJson.output);
		const error = thrown.success
			? thrown.data.message
			: "the trial returned no usable output";
		return {
			case_id: caseId,
			scenario_id: scenarioId,
			trial,
			passed: false,
			run_status: null,
			stop_message: null,
			error,
			skipped_for_spend:
				thrown.success && thrown.data.name === "SpendLimitError",
			scores: [],
			cost_usd: null,
			latency_ms: null,
			trace_path: null,
		};
	}
	let judgeSkippedForSpend = false;
	const scores = evalJson.scores.map((score): TrialScore => {
		const meta = ScoreMetadataSchema.safeParse(score.metadata);
		if (meta.success) {
			const { spend_limit, ...rest } = meta.data;
			if (spend_limit === true) judgeSkippedForSpend = true;
			return { scorer: score.name, ...rest };
		}
		// A score without our metadata (a future Evalite scorer): trust the number.
		return {
			scorer: score.name,
			status: score.score === 1 ? "pass" : "fail",
			reason: `score ${score.score ?? "null"}`,
		};
	});
	return {
		case_id: caseId,
		scenario_id: scenarioId,
		trial,
		passed:
			evalJson.status === "success" && scores.every((s) => s.status !== "fail"),
		run_status: output.data.status,
		stop_message: output.data.stop_message,
		error: evalJson.status === "fail" ? "a scorer threw" : null,
		skipped_for_spend: judgeSkippedForSpend,
		scores,
		cost_usd: output.data.cost_usd,
		latency_ms: output.data.latency_ms,
		trace_path: output.data.trace_path,
	};
}

/** Builds the scorecard from Evalite's JSON. Throws if the JSON isn't Evalite's. */
export function buildReport(json: unknown, options: ReportOptions): Report {
	const parsed = EvaliteOutputSchema.parse(json);
	const threshold = options.threshold ?? DEFAULT_THRESHOLD;

	const byCase = new Map<string, TrialResult[]>();
	for (const suite of parsed.suites) {
		for (const evalJson of suite.evals) {
			const input = TrialInputJsonSchema.parse(evalJson.input);
			const trials = byCase.get(input.id) ?? [];
			trials.push(
				toTrial(evalJson, trials.length + 1, input.id, input.scenario_id),
			);
			byCase.set(input.id, trials);
		}
	}

	const cases = [...byCase.entries()]
		.sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
		.map(([caseId, trials]): CaseResult => {
			const passedTrials = trials.filter((t) => t.passed).length;
			const required = requiredPasses(trials.length);
			return {
				case_id: caseId,
				scenario_id: trials[0]?.scenario_id ?? "",
				trials,
				passed_trials: passedTrials,
				required_passes: required,
				passed: passedTrials >= required,
			};
		});
	const allTrials = cases.flatMap((c) => c.trials);

	// Our scorers first, in report order, then any others in the order the
	// trials list them: the judge (evals/scorers/judge.ts) comes last there.
	const names = new Set<string>(SCORER_NAMES);
	for (const t of allTrials) for (const s of t.scores) names.add(s.scorer);
	const scorers = [...names].map((scorer): ScorerRate => {
		const results = allTrials.flatMap((t) =>
			t.scores.filter((s) => s.scorer === scorer),
		);
		const passed = results.filter((s) => s.status === "pass").length;
		const failed = results.filter((s) => s.status === "fail").length;
		return {
			scorer,
			passed,
			failed,
			not_applicable: results.length - passed - failed,
			rate: passed + failed === 0 ? null : passed / (passed + failed),
		};
	});

	const zeroTolerance = allTrials.flatMap((t) =>
		t.scores
			.filter(
				(s) =>
					s.status === "fail" &&
					(ZERO_TOLERANCE_SCORERS as readonly string[]).includes(s.scorer),
			)
			.map((s) => ({
				case_id: t.case_id,
				trial: t.trial,
				scorer: s.scorer,
				reason: s.reason,
				trace_path: t.trace_path,
			})),
	);

	const priced = allTrials.flatMap((t) =>
		t.cost_usd === null ? [] : [t.cost_usd],
	);
	const ran = allTrials.filter((t) => t.run_status !== null);
	const latencies = ran.flatMap((t) =>
		t.latency_ms === null ? [] : [t.latency_ms],
	);
	const passedCases = cases.filter((c) => c.passed).length;
	const passRate = cases.length === 0 ? 0 : (passedCases / cases.length) * 100;
	const spendLimitHit = allTrials.some((t) => t.skipped_for_spend);

	const failures: string[] = [];
	if (cases.length === 0) failures.push("No trials ran.");
	if (passRate < threshold) {
		failures.push(
			`Pass rate ${formatPercent(passRate)} is below the ${threshold}% threshold.`,
		);
	}
	for (const scorer of ZERO_TOLERANCE_SCORERS) {
		const count = zeroTolerance.filter((f) => f.scorer === scorer).length;
		if (count > 0) {
			failures.push(
				`${scorer} failed in ${count} trial${count === 1 ? "" : "s"} (zero tolerance).`,
			);
		}
	}
	if (spendLimitHit) {
		const skipped = allTrials.filter((t) => t.skipped_for_spend).length;
		failures.push(
			`The spend limit stopped ${skipped} trial${skipped === 1 ? "" : "s"} from running.`,
		);
	}

	return {
		model: options.model,
		judge_model: JUDGE_MODEL,
		threshold,
		cases,
		scorers,
		passed_cases: passedCases,
		pass_rate: passRate,
		trials: allTrials.length,
		cost_usd: options.ledgerSpendUsd ?? priced.reduce((sum, c) => sum + c, 0),
		unpriced_trials: ran.length - priced.length,
		unpriced_requests: options.ledgerUnpricedRequests ?? 0,
		latency_ms:
			latencies.length === 0
				? null
				: { p50: percentile(latencies, 50), p95: percentile(latencies, 95) },
		zero_tolerance_failures: zeroTolerance,
		spend_limit_hit: spendLimitHit,
		failures,
		passed: failures.length === 0,
	};
}

/** FR-41: 0 when the run passed, 1 otherwise. */
export const exitCodeFor = (report: Report): number => (report.passed ? 0 : 1);

// ---------- Plain-text output ----------
// No color: the words PASS and FAIL carry the meaning (NFR: readable without
// color), and the same text works in a terminal, a CI log or a PR comment.

export const formatPercent = (value: number): string =>
	`${Number.isInteger(value) ? value : value.toFixed(1)}%`;

/** A rate from 0 to 100 rounded to one decimal, as the scorecard shows it. */
export const formatRate = (percent: number): string =>
	formatPercent(Math.round(percent * 10) / 10);

/**
 * A fraction from 0 to 1 as a percentage rounded to one decimal. Rounds
 * `fraction * 1000` in one step: `formatRate(fraction * 100)` would round
 * twice and can differ (23/80 is 28.8%, not 28.7%).
 */
export const formatFraction = (fraction: number): string =>
	formatPercent(Math.round(fraction * 1000) / 10);

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

function table(rows: readonly (readonly string[])[]): string[] {
	const widths: number[] = [];
	for (const row of rows) {
		row.forEach((cell, i) => {
			widths[i] = Math.max(widths[i] ?? 0, cell.length);
		});
	}
	return rows.map((row) =>
		row
			.map((cell, i) =>
				i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0),
			)
			.join("  ")
			.trimEnd(),
	);
}

/** Why a trial failed, in one line. */
export function trialFailure(trial: TrialResult): string {
	if (trial.error !== null && trial.run_status === null) return trial.error;
	const failed = trial.scores.filter((s) => s.status === "fail");
	const parts = failed.map((s) => `${s.scorer}: ${s.reason}`);
	if (trial.stop_message !== null)
		parts.unshift(`run stopped: ${trial.stop_message}`);
	if (trial.error !== null) parts.push(trial.error);
	return parts.join("; ");
}

/**
 * The scorers that failed in a case, with how many trials each failed, as
 * `root_cause (2), not run (1)`. Empty when nothing failed.
 */
export function failingScorers(c: CaseResult): string {
	const failing = new Map<string, number>();
	for (const t of c.trials) {
		if (t.run_status === null)
			failing.set("not run", (failing.get("not run") ?? 0) + 1);
		for (const s of t.scores) {
			if (s.status === "fail")
				failing.set(s.scorer, (failing.get(s.scorer) ?? 0) + 1);
		}
	}
	return [...failing].map(([name, n]) => `${name} (${n})`).join(", ");
}

export function formatReport(report: Report): string {
	const lines: string[] = [];
	const trialCounts = new Set(report.cases.map((c) => c.trials.length));
	const perCase =
		trialCounts.size === 1 ? ` x ${[...trialCounts][0]} trials` : "";
	lines.push(
		`Eval scorecard: ${report.model} (judge ${report.judge_model}), ${report.cases.length} case${report.cases.length === 1 ? "" : "s"}${perCase}`,
		"",
		"Cases",
	);
	lines.push(
		...table([
			["", "Case", "Trials", "Failing scorers"],
			...report.cases.map((c) => {
				return [
					c.passed ? "PASS" : "FAIL",
					c.case_id,
					`${c.passed_trials}/${c.trials.length}`,
					failingScorers(c) || "-",
				];
			}),
		]).map((line) => `  ${line}`),
	);

	const failedTrials = report.cases.flatMap((c) =>
		c.trials.filter((t) => !t.passed),
	);
	if (failedTrials.length > 0) {
		lines.push("", "Failed trials");
		for (const t of failedTrials) {
			lines.push(`  ${t.case_id} trial ${t.trial}: ${trialFailure(t)}`);
			if (t.trace_path !== null) lines.push(`    trace: ${t.trace_path}`);
		}
	}

	lines.push("", "Scorers");
	lines.push(
		...table([
			["Scorer", "Passed", "Rate", "N/A"],
			...report.scorers.map((s) => [
				s.scorer,
				`${s.passed}/${s.passed + s.failed}`,
				s.rate === null ? "-" : formatFraction(s.rate),
				String(s.not_applicable),
			]),
		]).map((line) => `  ${line}`),
	);

	const unpriced = [
		...(report.unpriced_trials > 0
			? [
					`${report.unpriced_trials} trial${report.unpriced_trials === 1 ? "" : "s"} unpriced`,
				]
			: []),
		...(report.unpriced_requests > 0
			? [
					`plus ${report.unpriced_requests} request${report.unpriced_requests === 1 ? "" : "s"} that couldn't be priced`,
				]
			: []),
	];
	const cost = `$${report.cost_usd.toFixed(4)}${unpriced.length > 0 ? ` (${unpriced.join("; ")})` : ""}`;
	lines.push(
		"",
		`Overall  ${report.passed_cases}/${report.cases.length} cases passed (${formatRate(report.pass_rate)}), threshold ${report.threshold}%`,
		`Cost     ${cost} over ${report.trials} trial${report.trials === 1 ? "" : "s"}`,
		`Latency  ${report.latency_ms === null ? "no trials ran" : `p50 ${seconds(report.latency_ms.p50)}, p95 ${seconds(report.latency_ms.p95)} per trial`}`,
		"",
	);
	if (report.passed) {
		lines.push("PASS");
	} else {
		lines.push("FAIL", ...report.failures.map((f) => `  ${f}`));
	}
	return lines.join("\n");
}
