import { parseId, RUNBOOK_ID } from "../../src/domain/ids.js";
import { answerOf, noAnswerReason, resultFor, type Scorer } from "./types.js";

// FR-37 "Runbook match": the final answer references the answer key's
// runbook ID. N/A when the key's runbook is null (S3, S4).
//
// IDs are read the way `find_runbook` reads them (`parseId`), so `RB-07`,
// `rb-7`, `RB07` and `RB 7` all count as RB-07. A bare "runbook 7" doesn't:
// the answer must cite the ID.

const result = resultFor("runbook");

/** Runbook IDs written in `text`, canonical, in order of first mention. */
export function runbookIds(text: string): string[] {
	const found = (text.match(/\bRB[ \t_-]*\d+\b/gi) ?? []).flatMap((token) => {
		const id = parseId(RUNBOOK_ID, token);
		return id === undefined ? [] : [id];
	});
	return [...new Set(found)];
}

export const runbook: Scorer = (trial, evalCase) => {
	const id = evalCase.answer_key.runbook_id;
	if (id === null) return result("n/a", "the case has no runbook");
	const answer = answerOf(trial);
	if (answer === undefined) return result("fail", noAnswerReason(trial));
	const cited = runbookIds(answer);
	if (cited.includes(id)) return result("pass", `cites ${id}`);
	return result(
		"fail",
		cited.length === 0
			? `cites no runbook (expected ${id})`
			: `cites ${cited.join(", ")}, not ${id}`,
	);
};
