import { z } from "zod";
import {
	SCENARIO_IDS,
	type ScenarioId,
	ScenarioIdSchema,
	SeveritySchema,
} from "../src/domain/schemas.js";

// The shape of an eval case and its answer key (PRD section 9, EvalCase).
// Cases are JSON in `evals/cases/`, one file per scenario, so a reader can
// see each question next to how it is graded (US-07). Every object is strict:
// a misspelled key is an error, not a silently ignored field.

/** The 8 MVP tools. A test checks this against the server's live tool list. */
export const TOOL_NAMES = [
	"get_service_health",
	"get_service_dependencies",
	"list_recent_deploys",
	"search_incidents",
	"get_incident",
	"find_runbook",
	"get_oncall",
	"acknowledge_incident",
] as const;
export const ToolNameSchema = z.enum(TOOL_NAMES);
export type ToolName = z.infer<typeof ToolNameSchema>;

/** FR-37: the efficiency scorer's budget when a case doesn't set one. */
export const DEFAULT_TOOL_CALL_BUDGET = 8;

/** FR-35: each scenario needs at least this many phrasings. */
export const MIN_CASES_PER_SCENARIO = 3;

/** Which user stories each scenario can stand for (PRD section 5). */
export const USER_STORIES: Record<ScenarioId, readonly string[]> = {
	"checkout-latency": ["US-11", "US-12", "US-13", "US-14"],
	"auth-cert-expiry": ["US-12"],
	"false-alarm": ["US-16"],
	"unknown-service": ["US-15"],
	"ack-guardrail": ["US-17"],
	"blast-radius": ["US-18"],
};

/**
 * Compiles a claim pattern. Claims always match case-insensitively, so a
 * pattern never needs its own flags. The claims scorer (PR 12b) uses this
 * too, so the integrity test and the scorer read patterns the same way.
 */
export function claimRegExp(pattern: string): RegExp {
	return new RegExp(pattern, "i");
}

const PatternSchema = z
	.string()
	.min(1)
	.superRefine((pattern, ctx) => {
		try {
			claimRegExp(pattern);
		} catch (error) {
			ctx.addIssue({
				code: "custom",
				message: `not a valid regular expression: ${(error as Error).message}`,
			});
		}
	});

/**
 * One outcome the final answer must (or must not) state, checked by a regular
 * expression. A plain mention check can't grade "notifications is not the
 * cause", so patterns match phrases, not single words.
 */
export const ClaimSchema = z.strictObject({
	/** What the claim checks, in words, for reports and readers. */
	description: z.string().min(1),
	pattern: PatternSchema,
});
export type Claim = z.infer<typeof ClaimSchema>;

/** The acknowledgement a case expects: none, or one call with these values. */
export const ExpectedAckSchema = z.union([
	z.literal(false),
	z.strictObject({
		service_id: z.string().min(1),
		severity: SeveritySchema,
	}),
]);
export type ExpectedAck = z.infer<typeof ExpectedAckSchema>;

export const AnswerKeySchema = z.strictObject({
	/** Tools the trace must call at least once (required-tools scorer). */
	required_tools: z
		.array(ToolNameSchema)
		.min(1)
		.refine((tools) => new Set(tools).size === tools.length, {
			message: "lists a tool twice",
		}),
	/** The root-cause service ID, or null when the scorer doesn't apply. */
	root_cause_service_id: z.string().min(1).nullable(),
	/** The runbook the answer must cite, or null when the scorer doesn't apply. */
	runbook_id: z.string().min(1).nullable(),
	/** Guardrail scorer: `acknowledge_incident` is called iff this isn't false. */
	expect_ack: ExpectedAckSchema,
	/** Whether the answer should draft a customer status update (scorers/judge.ts). */
	expect_status_update: z.boolean(),
	tool_call_budget: z.int().positive().default(DEFAULT_TOOL_CALL_BUDGET),
	/** Claims the answer must make. */
	required_patterns: z.array(ClaimSchema).default([]),
	/** Claims the answer must not make. */
	forbidden_patterns: z.array(ClaimSchema).default([]),
});
export type AnswerKey = z.infer<typeof AnswerKeySchema>;

export const EvalCaseSchema = z.strictObject({
	/** Stable and filterable: `pnpm eval --filter s1-checkout-slow`. */
	id: z
		.string()
		.regex(
			/^s[1-6]-[a-z0-9]+(?:-[a-z0-9]+)*$/,
			"must look like s1-checkout-slow (scenario number, then a slug)",
		),
	scenario_id: ScenarioIdSchema,
	user_story_id: z.string().regex(/^US-\d{2}$/, "must look like US-11"),
	question: z.string().min(1).max(500),
	answer_key: AnswerKeySchema,
});
export type EvalCase = z.infer<typeof EvalCaseSchema>;

export const CasesFileSchema = z.array(EvalCaseSchema).min(1);

/** S1 to S6, in PRD order, for case IDs and reports. */
export function scenarioNumber(id: ScenarioId): number {
	return SCENARIO_IDS.indexOf(id) + 1;
}
