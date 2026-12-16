import type { Trace } from "../../src/agent/trace.js";
import type { Catalog } from "../../src/domain/fixtures.js";
import type { Scenario } from "../../src/domain/schemas.js";
import type { EvalCase } from "../schema.js";

// Shared types for the deterministic scorers (PRD FR-37). Each scorer is a
// pure function of one trial's trace, its case and the fixtures: no API
// calls, no clock, no I/O. That keeps them unit-testable against hand-built
// traces and lets the Evalite wiring (evals/task.ts) wrap them unchanged.

/** The parts of a trace the scorers read. Tests build these by hand. */
export type TrialTrace = Pick<
	Trace,
	"question" | "status" | "final_text" | "tool_calls"
>;

/** The fixtures a trial ran against. */
export interface ScoringContext {
	readonly catalog: Catalog;
	readonly scenario: Scenario;
}

/**
 * `n/a` means the scorer doesn't apply to this case (the root-cause scorer
 * on S3, for example). It neither passes nor fails the trial, and reports
 * leave it out of the scorer's pass rate. Evalite has no N/A score (it
 * reports `null` as 0), so `toEvaliteScore` in evals/task.ts maps it to 1
 * and keeps the real status in the score's metadata.
 */
export type ScoreStatus = "pass" | "fail" | "n/a";

export const SCORER_NAMES = [
	"required_tools",
	"argument_validity",
	"root_cause",
	"runbook",
	"no_hallucinated_ids",
	"guardrail",
	"efficiency",
	"claims",
] as const;
export type ScorerName = (typeof SCORER_NAMES)[number];

export interface ScoreResult {
	readonly scorer: ScorerName;
	readonly status: ScoreStatus;
	/** One line saying why, for reports and for a person reading a trace. */
	readonly reason: string;
}

export type Scorer = (
	trial: TrialTrace,
	evalCase: EvalCase,
	context: ScoringContext,
) => ScoreResult;

/** Builds a result for one scorer, so each file names itself once. */
export const resultFor =
	(scorer: ScorerName) =>
	(status: ScoreStatus, reason: string): ScoreResult => ({
		scorer,
		status,
		reason,
	});

/**
 * The final answer, or undefined when the run stopped without one. Answer
 * scorers fail such a run with {@link noAnswerReason} rather than grade an
 * empty string.
 */
export function answerOf(trial: TrialTrace): string | undefined {
	return trial.status === "answered" && trial.final_text !== ""
		? trial.final_text
		: undefined;
}

export const noAnswerReason = (trial: TrialTrace): string =>
	`no final answer (run status: ${trial.status})`;

/** Escapes text for use inside a regular expression. */
export const escapeRegExp = (text: string): string =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
