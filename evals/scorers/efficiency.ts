import { resultFor, type Scorer } from "./types.js";

// FR-37 "Efficiency": total tool calls at or below the case's budget
// (`tool_call_budget`, default 8). The agent loop's own cap is 12, so a run
// that hits the cap always fails here too.

const result = resultFor("efficiency");

export const efficiency: Scorer = (trial, evalCase) => {
	const used = trial.tool_calls.length;
	const budget = evalCase.answer_key.tool_call_budget;
	return used <= budget
		? result("pass", `${used} of ${budget} tool calls`)
		: result("fail", `${used} tool calls, over the budget of ${budget}`);
};
