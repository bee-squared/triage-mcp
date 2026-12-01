import type { Service } from "../../src/domain/schemas.js";
import {
	answerOf,
	escapeRegExp,
	noAnswerReason,
	resultFor,
	type Scorer,
} from "./types.js";

// FR-37 "Root-cause match": the final answer names the answer key's
// root-cause service, by ID or display name. N/A when the key's root cause
// is null (S3, S4).
//
// "Normalized string match" (PRD) means: case-insensitive, spaces and hyphens
// interchangeable (`payment gateway`, `Payment-Gateway`), and whole tokens
// only. Plain substring matching would let `auth` hit "authentication" and
// "unauthorized" (plan correction for PR 12b), so the match can't touch a
// letter, digit or hyphen on either side: `auth` doesn't match `oauth` or
// `auth-proxy` either, but `auth's` and `(auth)` still do.

const result = resultFor("root_cause");

/** A whole-token, case-insensitive pattern for a service ID or name. */
export function serviceMention(service: Pick<Service, "id" | "name">): RegExp {
	const term = (text: string) =>
		text
			.trim()
			.split(/[\s-]+/)
			.map(escapeRegExp)
			.join("[\\s-]+");
	const alternatives = [...new Set([term(service.id), term(service.name)])];
	return new RegExp(
		`(?<![\\p{L}\\p{N}-])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}-])`,
		"iu",
	);
}

export const rootCause: Scorer = (trial, evalCase, { catalog }) => {
	const id = evalCase.answer_key.root_cause_service_id;
	if (id === null) return result("n/a", "the case has no root-cause service");
	const answer = answerOf(trial);
	if (answer === undefined) return result("fail", noAnswerReason(trial));
	// The integrity check (FR-34) guarantees the ID exists; fall back to the
	// bare ID so a hand-built case in a test still scores.
	const service = catalog.services.find((s) => s.id === id) ?? {
		id,
		name: id,
	};
	return serviceMention(service).test(answer)
		? result("pass", `names ${id}`)
		: result("fail", `never names ${id} (or "${service.name}")`);
};
