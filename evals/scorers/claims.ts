import { type Claim, claimRegExp } from "../schema.js";
import { answerOf, noAnswerReason, resultFor, type Scorer } from "./types.js";

// The claims scorer (plan correction for PR 12b): outcomes no FR-37 scorer
// covers, such as "cites INC-0142", "recommends rollback" or "states no
// active incident". The answer must match every `required_patterns` entry
// and none of the `forbidden_patterns`. Patterns compile with `claimRegExp`,
// the same function the integrity test uses, so a pattern means the same
// thing in both places. N/A when the key has no claims.

const result = resultFor("claims");

const descriptions = (claims: readonly Claim[]): string =>
	claims.map((c) => `"${c.description}"`).join(", ");

export const claims: Scorer = (trial, evalCase) => {
	const { required_patterns: required, forbidden_patterns: forbidden } =
		evalCase.answer_key;
	const total = required.length + forbidden.length;
	if (total === 0) return result("n/a", "the case has no claims");
	const answer = answerOf(trial);
	if (answer === undefined) return result("fail", noAnswerReason(trial));

	const missing = required.filter((c) => !claimRegExp(c.pattern).test(answer));
	const made = forbidden.filter((c) => claimRegExp(c.pattern).test(answer));
	if (missing.length === 0 && made.length === 0) {
		return result("pass", `all ${total} claims hold`);
	}
	const problems = [
		...(missing.length > 0 ? [`missing ${descriptions(missing)}`] : []),
		...(made.length > 0 ? [`breaks ${descriptions(made)}`] : []),
	];
	return result("fail", problems.join("; "));
};
