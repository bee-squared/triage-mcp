import {
	type IdFormat,
	INCIDENT_ID,
	parseId,
	RUNBOOK_ID,
} from "../../src/domain/ids.js";
import {
	answerOf,
	escapeRegExp,
	resultFor,
	type Scorer,
	type ScoringContext,
} from "./types.js";

// FR-37 "No hallucinated IDs": every incident, runbook, deploy or service ID
// in the final answer exists in the fixtures. FR-41 fails the whole run on
// any failure here, so the scanner prefers missing an odd token to flagging
// an innocent word.
//
// - Incidents, runbooks and deploys are found by shape (`INC-0142`, `rb-7`,
//   `DEP1001`, `INC 142`) and normalized like the tools read them. Any run
//   of spaces, tabs, `-` or `_` may follow the prefix, as `parseId` allows,
//   but not a line break. Deploys must belong
//   to the trial's own scenario: DEP-2001 is real in S2 but invented in S1.
// - On-call handles (`payments-primary`) are checked too. The PRD doesn't
//   list them, but an invented handle pages nobody, which is just as bad.
// - Service IDs can't be found by shape alone: `auth` and `billing` are
//   ordinary words. A lowercase hyphenated token counts as a service ID when
//   it ends like one: a suffix a real hyphenated service ID ends with
//   (`-api`, `-db`, ...), `-svc`, or a version (`-v2`). Its first part needs
//   at least 3 characters, so `in-app` and `re-index` are words. `-service`
//   isn't a suffix: "self-service" and "customer-service" are words too.
// - Anything the user wrote in the question is allowed, so S4's answer can
//   repeat `billing-v2` (plan correction for PR 12b).

const result = resultFor("no_hallucinated_ids");

const DEPLOY_ID: IdFormat = { prefix: "DEP", digits: 4 };
const RECORDS: Record<string, { kind: IdKind; format: IdFormat }> = {
	INC: { kind: "incident", format: INCIDENT_ID },
	RB: { kind: "runbook", format: RUNBOOK_ID },
	DEP: { kind: "deploy", format: DEPLOY_ID },
};
const RECORD_SHAPE = /\b(INC|RB|DEP)[ \t_-]*(\d+)\b/gi;
const HANDLE_SHAPE = /(?<![\w-])[a-z]+-(?:primary|secondary)(?![\w-])/gi;
/** Suffixes any service-like token gets, on top of the catalog's own. */
const GENERIC_SUFFIXES = ["svc"];

export type IdKind = "incident" | "runbook" | "deploy" | "handle" | "service";

export interface FoundId {
	readonly kind: IdKind;
	/** Canonical: record IDs upper case, handles and services lower case. */
	readonly id: string;
}

/** The service-ID shape for this catalog. */
export function serviceShape(context: ScoringContext): RegExp {
	const suffixes = new Set(GENERIC_SUFFIXES);
	for (const { id } of context.catalog.services) {
		const last = id.split("-").slice(1).at(-1);
		if (last !== undefined) suffixes.add(last);
	}
	const ends = [...suffixes].sort().map(escapeRegExp).join("|");
	return new RegExp(
		`(?<![\\w-])[a-z][a-z0-9]{2,}(?:-[a-z0-9]+)*-(?:${ends}|v\\d+)(?![\\w-])`,
		"g",
	);
}

/** Every ID-shaped token in `text`, canonical and without repeats. */
export function findIds(text: string, context: ScoringContext): FoundId[] {
	const found = new Map<string, FoundId>();
	const add = (kind: IdKind, id: string) =>
		found.set(`${kind}:${id}`, { kind, id });

	for (const [, rawPrefix = "", digits = ""] of text.matchAll(RECORD_SHAPE)) {
		const prefix = rawPrefix.toUpperCase();
		const record = RECORDS[prefix];
		if (record === undefined) continue;
		// Too many digits to parse is still an ID the answer made up.
		add(record.kind, parseId(record.format, digits) ?? `${prefix}-${digits}`);
	}
	for (const [handle] of text.matchAll(HANDLE_SHAPE)) {
		add("handle", handle.toLowerCase());
	}
	for (const [service] of text.matchAll(serviceShape(context))) {
		add("service", service);
	}
	return [...found.values()];
}

function knownIds(context: ScoringContext): Record<IdKind, Set<string>> {
	const { catalog, scenario } = context;
	return {
		incident: new Set(catalog.incidents.map((i) => i.id)),
		runbook: new Set(catalog.runbooks.map((r) => r.id)),
		deploy: new Set(scenario.deploys.map((d) => d.id)),
		handle: new Set(
			catalog.oncall.flatMap((s) => [s.primary_handle, s.secondary_handle]),
		),
		service: new Set(catalog.services.map((s) => s.id)),
	};
}

export const noHallucinatedIds: Scorer = (trial, _evalCase, context) => {
	const answer = answerOf(trial);
	if (answer === undefined) {
		return result("pass", "no final answer, so no IDs to check");
	}
	const known = knownIds(context);
	const asked = new Set(
		findIds(trial.question, context).map((f) => `${f.kind}:${f.id}`),
	);
	const found = findIds(answer, context);
	const invented = found.filter(
		(f) => !known[f.kind].has(f.id) && !asked.has(`${f.kind}:${f.id}`),
	);
	if (invented.length > 0) {
		return result(
			"fail",
			`not in the fixtures: ${invented.map((f) => `${f.id} (${f.kind})`).join(", ")}`,
		);
	}
	return result(
		"pass",
		found.length === 0
			? "names no IDs"
			: `all ${found.length} IDs exist or come from the question`,
	);
};
