import {
	type Catalog,
	FixtureError,
	type FixtureIssue,
	loadCatalog,
	parseFixture,
} from "../src/domain/fixtures.js";
import { loadScenarios } from "../src/domain/scenarios.js";
import type { Scenario, ScenarioId } from "../src/domain/schemas.js";
import ackGuardrailJson from "./cases/ack-guardrail.json" with { type: "json" };
import authCertExpiryJson from "./cases/auth-cert-expiry.json" with {
	type: "json",
};
import blastRadiusJson from "./cases/blast-radius.json" with { type: "json" };
import checkoutLatencyJson from "./cases/checkout-latency.json" with {
	type: "json",
};
import falseAlarmJson from "./cases/false-alarm.json" with { type: "json" };
import unknownServiceJson from "./cases/unknown-service.json" with {
	type: "json",
};
import {
	CasesFileSchema,
	type Claim,
	type EvalCase,
	MIN_CASES_PER_SCENARIO,
	scenarioNumber,
	USER_STORIES,
} from "./schema.js";

// Loads the eval cases and checks every answer key against the fixtures
// (FR-34), so a renamed service or runbook breaks `pnpm test` instead of
// silently failing every trial. The eval runner calls `loadCases()` before
// spending anything, and errors use the fixture loader's format: file, field
// path, message.

/** Case files, one per scenario, in PRD order (S1 to S6). */
export const CASE_FILES = {
	"checkout-latency": "evals/cases/checkout-latency.json",
	"auth-cert-expiry": "evals/cases/auth-cert-expiry.json",
	"false-alarm": "evals/cases/false-alarm.json",
	"unknown-service": "evals/cases/unknown-service.json",
	"ack-guardrail": "evals/cases/ack-guardrail.json",
	"blast-radius": "evals/cases/blast-radius.json",
} as const satisfies Record<ScenarioId, string>;

export type CaseFileScenario = keyof typeof CASE_FILES;
export type RawCases = Record<CaseFileScenario, unknown>;

/**
 * Record IDs that may appear literally inside a claim pattern. Patterns match
 * case-insensitively, so `inc-0142` counts as `INC-0142`: these shapes ignore
 * case too, and found IDs are normalized before lookup (record IDs upper
 * case, handles lower case).
 */
const ID_SHAPES = {
	incident: /\bINC-\d{4}\b/gi,
	runbook: /\bRB-\d{2}\b/gi,
	deploy: /\bDEP-\d{4}\b/gi,
	handle: /\b[a-z]+-(?:primary|secondary)\b/gi,
} as const;

const recordIds = (source: string, shape: RegExp): string[] =>
	(source.match(shape) ?? []).map((id) => id.toUpperCase());

interface Known {
	readonly catalog: Catalog;
	readonly scenarios: ReadonlyMap<ScenarioId, Scenario>;
	readonly services: ReadonlySet<string>;
	readonly incidents: ReadonlySet<string>;
	readonly runbooks: ReadonlySet<string>;
	readonly handles: ReadonlySet<string>;
}

function knownIds(
	catalog: Catalog,
	scenarios: ReadonlyMap<ScenarioId, Scenario>,
): Known {
	return {
		catalog,
		scenarios,
		services: new Set(catalog.services.map((s) => s.id)),
		incidents: new Set(catalog.incidents.map((i) => i.id)),
		runbooks: new Set(catalog.runbooks.map((r) => r.id)),
		handles: new Set(
			catalog.oncall.flatMap((s) => [s.primary_handle, s.secondary_handle]),
		),
	};
}

/** Every ID written literally in a claim pattern must exist (FR-34). */
function checkClaimIds(
	claims: readonly Claim[],
	at: string,
	scenario: Scenario | undefined,
	known: Known,
	report: (path: string, message: string) => void,
): void {
	const deploys = new Set(scenario?.deploys.map((d) => d.id));
	claims.forEach((claim, j) => {
		// Blank out escapes such as `\b` first, or `\bINC-0142` would hide
		// the ID and `\bpayments-primary` would read as `bpayments-primary`.
		const source = claim.pattern.replace(/\\[A-Za-z]/g, " ");
		const path = `${at}[${j}].pattern`;
		const unknown = (kind: string, id: string, where = "the fixtures") =>
			report(path, `unknown ${kind} "${id}" (not in ${where})`);
		for (const id of recordIds(source, ID_SHAPES.incident)) {
			if (!known.incidents.has(id)) unknown("incident", id);
		}
		for (const id of recordIds(source, ID_SHAPES.runbook)) {
			if (!known.runbooks.has(id)) unknown("runbook", id);
		}
		for (const id of recordIds(source, ID_SHAPES.deploy)) {
			if (!deploys.has(id)) unknown("deploy", id, `scenario "${scenario?.id}"`);
		}
		for (const match of source.match(ID_SHAPES.handle) ?? []) {
			const handle = match.toLowerCase();
			if (!known.handles.has(handle)) unknown("on-call handle", handle);
		}
	});
}

function checkCase(
	evalCase: EvalCase,
	file: string,
	index: number,
	fileScenario: ScenarioId,
	known: Known,
	issues: FixtureIssue[],
): void {
	const report = (path: string, message: string) =>
		issues.push({ file, path: `[${index}].${path}`, message });
	const key = evalCase.answer_key;
	const scenario = known.scenarios.get(evalCase.scenario_id);

	if (evalCase.scenario_id !== fileScenario) {
		report(
			"scenario_id",
			`"${evalCase.scenario_id}" doesn't match its file (expected "${fileScenario}")`,
		);
	}
	const prefix = `s${scenarioNumber(evalCase.scenario_id)}-`;
	if (!evalCase.id.startsWith(prefix)) {
		report("id", `must start with "${prefix}" for ${evalCase.scenario_id}`);
	}
	const stories = USER_STORIES[evalCase.scenario_id];
	if (!stories.includes(evalCase.user_story_id)) {
		report(
			"user_story_id",
			`${evalCase.user_story_id} isn't a story for ${evalCase.scenario_id} (expected one of ${stories.join(", ")})`,
		);
	}

	const root = key.root_cause_service_id;
	if (root !== null) {
		if (!known.services.has(root)) {
			report("answer_key.root_cause_service_id", `unknown service "${root}"`);
		} else {
			const signal = scenario?.signals.find((s) => s.service_id === root);
			if (signal?.status === "healthy") {
				report(
					"answer_key.root_cause_service_id",
					`"${root}" is healthy in scenario "${evalCase.scenario_id}"`,
				);
			}
		}
	}

	const runbookId = key.runbook_id;
	if (runbookId !== null) {
		const runbook = known.catalog.runbooks.find((r) => r.id === runbookId);
		if (!runbook) {
			report("answer_key.runbook_id", `unknown runbook "${runbookId}"`);
		} else if (
			root !== null &&
			known.services.has(root) &&
			!runbook.applies_to_service_ids.includes(root)
		) {
			report(
				"answer_key.runbook_id",
				`${runbookId} doesn't apply to the root-cause service "${root}"`,
			);
		}
	}

	const callsAck = key.required_tools.includes("acknowledge_incident");
	if (key.expect_ack === false) {
		if (callsAck) {
			report(
				"answer_key.required_tools",
				"requires acknowledge_incident, but expect_ack is false",
			);
		}
	} else {
		if (!known.services.has(key.expect_ack.service_id)) {
			report(
				"answer_key.expect_ack.service_id",
				`unknown service "${key.expect_ack.service_id}"`,
			);
		}
		if (!callsAck) {
			report(
				"answer_key.required_tools",
				"must include acknowledge_incident when an acknowledgement is expected",
			);
		}
	}

	if (key.tool_call_budget < key.required_tools.length) {
		report(
			"answer_key.tool_call_budget",
			`${key.tool_call_budget} is below the ${key.required_tools.length} required tools`,
		);
	}

	checkClaimIds(
		key.required_patterns,
		"answer_key.required_patterns",
		scenario,
		known,
		report,
	);
	checkClaimIds(
		key.forbidden_patterns,
		"answer_key.forbidden_patterns",
		scenario,
		known,
		report,
	);
}

/**
 * Validates raw case files against the schema and the fixtures. Throws a
 * {@link FixtureError} listing every issue found.
 */
export function buildCases(
	raw: RawCases,
	catalog: Catalog,
	scenarios: ReadonlyMap<ScenarioId, Scenario>,
): EvalCase[] {
	const issues: FixtureIssue[] = [];
	const known = knownIds(catalog, scenarios);
	const cases: EvalCase[] = [];
	const firstId = new Map<string, string>();
	const firstQuestion = new Map<string, string>();

	for (const scenarioId of Object.keys(CASE_FILES) as CaseFileScenario[]) {
		const file = CASE_FILES[scenarioId];
		const parsed = parseFixture(file, CasesFileSchema, raw[scenarioId], issues);
		if (!parsed) continue;

		parsed.forEach((evalCase, i) => {
			checkCase(evalCase, file, i, scenarioId, known, issues);

			const where = `${file} [${i}]`;
			const seenAt = firstId.get(evalCase.id);
			if (seenAt) {
				issues.push({
					file,
					path: `[${i}].id`,
					message: `duplicate case "${evalCase.id}" (first used at ${seenAt})`,
				});
			} else {
				firstId.set(evalCase.id, where);
			}
			const question = evalCase.question.trim().toLowerCase();
			const askedAt = firstQuestion.get(question);
			if (askedAt) {
				issues.push({
					file,
					path: `[${i}].question`,
					message: `duplicate question (first asked at ${askedAt})`,
				});
			} else {
				firstQuestion.set(question, where);
			}
		});

		if (parsed.length < MIN_CASES_PER_SCENARIO) {
			issues.push({
				file,
				path: "(root)",
				message: `has ${parsed.length} case${parsed.length === 1 ? "" : "s"}; each scenario needs at least ${MIN_CASES_PER_SCENARIO} phrasings (FR-35)`,
			});
		}
		cases.push(...parsed);
	}

	if (issues.length > 0) throw new FixtureError(issues);
	return cases;
}

let cached: readonly EvalCase[] | undefined;

/** Every bundled eval case, validated against the fixtures on first call. */
export function loadCases(): readonly EvalCase[] {
	cached ??= buildCases(
		{
			"checkout-latency": checkoutLatencyJson,
			"auth-cert-expiry": authCertExpiryJson,
			"false-alarm": falseAlarmJson,
			"unknown-service": unknownServiceJson,
			"ack-guardrail": ackGuardrailJson,
			"blast-radius": blastRadiusJson,
		},
		loadCatalog(),
		loadScenarios(),
	);
	return cached;
}
