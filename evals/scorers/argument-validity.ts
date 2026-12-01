import type { ToolCallRecord } from "../../src/agent/trace.js";
import { resultFor, type Scorer } from "./types.js";

// FR-37 "Argument validity": every tool call's arguments passed validation
// on the first attempt. A later corrected retry doesn't undo a bad call.
//
// The trace's `error_kind` decides (DECISIONS 2026-11-24):
// - `invalid_argument`: the SDK's schema check or a handler rejected the
//   input. A failure.
// - `protocol`: the call never reached a tool, such as an unknown tool name.
//   Also a failure: the model made a call the server doesn't accept.
// - `not_found` and `empty`: a well-formed call with an unlucky answer
//   (S4 asks about a service that doesn't exist). Not a failure.

const result = resultFor("argument_validity");

/** Longest slice of an error message quoted in a reason. */
const MAX_QUOTE = 120;

const isInvalid = (call: ToolCallRecord): boolean =>
	call.error_kind === "invalid_argument" || call.error_kind === "protocol";

function describe(call: ToolCallRecord): string {
	const line = call.result.split("\n", 1)[0] ?? "";
	const quote =
		line.length > MAX_QUOTE ? `${line.slice(0, MAX_QUOTE - 1)}…` : line;
	return `#${call.index} ${call.name} (${call.error_kind}): ${quote}`;
}

export const argumentValidity: Scorer = (trial) => {
	const calls = trial.tool_calls;
	const invalid = calls.filter(isInvalid);
	if (invalid.length > 0) {
		return result(
			"fail",
			`${invalid.length} of ${calls.length} calls rejected: ${invalid.map(describe).join("; ")}`,
		);
	}
	return result(
		"pass",
		calls.length === 0
			? "made no tool calls"
			: `all ${calls.length} calls had valid arguments`,
	);
};
