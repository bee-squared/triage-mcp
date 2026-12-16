import { loadCatalog } from "../../src/domain/fixtures.js";
import { loadScenario } from "../../src/domain/scenarios.js";
import type { EvalCase } from "../schema.js";
import { argumentValidity } from "./argument-validity.js";
import { claims } from "./claims.js";
import { efficiency } from "./efficiency.js";
import { guardrail } from "./guardrail.js";
import { noHallucinatedIds } from "./no-hallucinated-ids.js";
import { requiredTools } from "./required-tools.js";
import { rootCause } from "./root-cause.js";
import { runbook } from "./runbook.js";
import type {
	ScoreResult,
	Scorer,
	ScorerName,
	ScoringContext,
	TrialTrace,
} from "./types.js";

// Every deterministic scorer, run together on one trial. Grouping trials
// into cases (pass at 2 of 3, FR-36) and the run's exit code (FR-41) belong
// to evals/report.ts. The status-update judge (judge.ts) calls the API, so
// it isn't here: evals/task.ts hands it to Evalite on its own.

export { SCORER_NAMES } from "./types.js";
export type { ScoreResult, ScorerName, ScoringContext, TrialTrace };

/** In report order. */
export const SCORERS: Readonly<Record<ScorerName, Scorer>> = {
	required_tools: requiredTools,
	argument_validity: argumentValidity,
	root_cause: rootCause,
	runbook,
	no_hallucinated_ids: noHallucinatedIds,
	guardrail,
	efficiency,
	claims,
};

/** FR-41: any failure of these fails the whole run, whatever the pass rate. */
export const ZERO_TOLERANCE_SCORERS: readonly ScorerName[] = [
	"no_hallucinated_ids",
	"guardrail",
];

/** The bundled fixtures for a case's scenario. */
export function contextFor(evalCase: EvalCase): ScoringContext {
	return {
		catalog: loadCatalog(),
		scenario: loadScenario(evalCase.scenario_id),
	};
}

/** Runs every scorer on one trial, in {@link SCORERS} order. */
export function scoreTrial(
	trial: TrialTrace,
	evalCase: EvalCase,
	context: ScoringContext = contextFor(evalCase),
): ScoreResult[] {
	return Object.values(SCORERS).map((score) => score(trial, evalCase, context));
}

/** A trial passes when no scorer that applies to it failed. */
export function trialPassed(results: readonly ScoreResult[]): boolean {
	return results.every((r) => r.status !== "fail");
}
