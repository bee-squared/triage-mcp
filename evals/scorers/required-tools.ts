import { resultFor, type Scorer } from "./types.js";

// FR-37 "Required tools called": every tool in the answer key's required set
// was called at least once. A call counts whatever its outcome; a call with
// bad arguments fails the argument-validity scorer instead.

const result = resultFor("required_tools");

export const requiredTools: Scorer = (trial, evalCase) => {
	const called = new Set(trial.tool_calls.map((c) => c.name));
	const required = evalCase.answer_key.required_tools;
	const missing = required.filter((tool) => !called.has(tool));
	return missing.length === 0
		? result("pass", `called all ${required.length} required tools`)
		: result("fail", `never called ${missing.join(", ")}`);
};
