import { join } from "node:path";
import { type CreateMessage, runAgent } from "../src/agent/loop.js";
import { connectInProcess } from "../src/agent/mcp.js";
import type { TokenUsage } from "../src/agent/pricing.js";
import { type Trace, writeTrace } from "../src/agent/trace.js";
import { assertUnderLimit, recordSpend } from "./ledger.js";
import type { AnswerKey, EvalCase } from "./schema.js";
import {
	contextFor,
	SCORER_NAMES,
	SCORERS,
	type ScoreResult,
	type ScorerName,
	type TrialTrace,
} from "./scorers/index.js";

// One eval trial, and the adapters between our scorers and Evalite. The
// trial runs the same agent loop as `pnpm triage` (FR-31) against a fresh
// server and acknowledgement store, with the refusal fallback off so a score
// measures one model. Nothing here imports Evalite, so tests run it with a
// fake Claude client.

/** What Evalite stores as a trial's input: the case without its key. */
export type TrialInput = Omit<EvalCase, "answer_key">;

/** Splits a case into Evalite's `input` and `expected`. */
export function toDataPoint(evalCase: EvalCase): {
	input: TrialInput;
	expected: AnswerKey;
} {
	const { answer_key, ...input } = evalCase;
	return { input, expected: answer_key };
}

/** Puts a case back together from Evalite's `input` and `expected`. */
export const fromDataPoint = (
	input: TrialInput,
	expected: AnswerKey,
): EvalCase => ({ ...input, answer_key: expected });

/**
 * What a trial returns, and what Evalite stores as its output: the parts of
 * the trace the scorers read, plus cost, latency and the trace file, which
 * the report reads. The full trace (messages, turns) stays in its file.
 */
export interface TrialOutput extends TrialTrace {
	readonly case_id: string;
	readonly run_id: string;
	readonly model: string;
	readonly served_models: readonly string[];
	readonly stop_message: string | null;
	readonly usage: TokenUsage;
	readonly cost_usd: number | null;
	readonly latency_ms: number;
	/** `null` when the trace couldn't be saved. */
	readonly trace_path: string | null;
}

export interface TrialDeps {
	readonly createMessage: CreateMessage;
	readonly model: string;
	/** Run directory: traces go to `<runDir>/traces/<case id>/`. */
	readonly runDir: string;
	/** The spend guard. Omit only in tests. */
	readonly ledger?: { readonly path: string; readonly maxCostUsd: number };
	/** Where a failed trace save is reported. */
	readonly warn?: (message: string) => void;
}

/**
 * Runs the agent once on a case. Throws `SpendLimitError` without calling
 * the API when the ledger has reached the limit; otherwise never throws for
 * API errors, which come back as a run status the scorers grade.
 */
export async function runTrial(
	evalCase: EvalCase,
	deps: TrialDeps,
): Promise<TrialOutput> {
	const { ledger, warn = (m) => console.error(m) } = deps;
	if (ledger) await assertUnderLimit(ledger.path, ledger.maxCostUsd);

	const session = await connectInProcess({ scenario: evalCase.scenario_id });
	let trace: Trace;
	try {
		trace = await runAgent({
			question: evalCase.question,
			session,
			createMessage: deps.createMessage,
			scenario: evalCase.scenario_id,
			model: deps.model,
			fallback: false,
		});
	} finally {
		await session.close();
	}

	if (ledger) {
		await recordSpend(ledger.path, {
			case_id: evalCase.id,
			run_id: trace.run_id,
			cost_usd: trace.cost_usd,
		});
	}
	let tracePath: string | null = null;
	try {
		tracePath = await writeTrace(
			trace,
			join(deps.runDir, "traces", evalCase.id),
		);
	} catch (error) {
		warn(
			`Could not save the trace for ${evalCase.id}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return {
		case_id: evalCase.id,
		run_id: trace.run_id,
		question: trace.question,
		status: trace.status,
		stop_message: trace.stop_message,
		final_text: trace.final_text,
		tool_calls: trace.tool_calls,
		model: trace.model,
		served_models: trace.served_models,
		usage: trace.usage,
		cost_usd: trace.cost_usd,
		latency_ms: trace.latency_ms,
		trace_path: tracePath,
	};
}

/** What each Evalite score carries, so the report can recover `n/a`. */
export interface ScoreMetadata {
	readonly status: ScoreResult["status"];
	readonly reason: string;
}

export interface EvaliteScore {
	readonly score: number;
	readonly metadata: ScoreMetadata;
}

/**
 * Evalite has no N/A score and reports `null` as 0, so `n/a` becomes 1 (it
 * doesn't count against the trial) and the real status rides in the
 * metadata. The report reads the metadata, never the number.
 */
export function toEvaliteScore(result: ScoreResult): EvaliteScore {
	return {
		score: result.status === "fail" ? 0 : 1,
		metadata: { status: result.status, reason: result.reason },
	};
}

export interface ScorerInput {
	readonly input: TrialInput;
	readonly output: TrialOutput;
	readonly expected: AnswerKey;
}

/** One deterministic scorer, shaped as an Evalite scorer object. */
export function evaliteScorer(name: ScorerName): {
	name: ScorerName;
	scorer: (opts: ScorerInput) => EvaliteScore;
} {
	return {
		name,
		scorer: ({ input, output, expected }) => {
			const evalCase = fromDataPoint(input, expected);
			return toEvaliteScore(
				SCORERS[name](output, evalCase, contextFor(evalCase)),
			);
		},
	};
}

/** Every deterministic scorer, in report order. */
export const EVALITE_SCORERS = SCORER_NAMES.map(evaliteScorer);

/** Extra columns in the Evalite UI: enough to spot a failure at a glance. */
export function trialColumns(
	output: TrialOutput,
	scores: readonly { name: string; metadata?: unknown }[],
): { label: string; value: unknown }[] {
	const failed = scores
		.filter((s) => (s.metadata as ScoreMetadata | undefined)?.status === "fail")
		.map((s) => s.name);
	return [
		{ label: "Case", value: output.case_id },
		{ label: "Run", value: output.status },
		{ label: "Tool calls", value: output.tool_calls.length },
		{
			label: "Cost",
			value:
				output.cost_usd === null ? "unknown" : `$${output.cost_usd.toFixed(4)}`,
		},
		{ label: "Failed", value: failed.length > 0 ? failed.join(", ") : "none" },
	];
}
