import { describe, expect, it } from "vitest";
import { loadCases } from "../../evals/cases.js";
import type { EvalCase, ToolName } from "../../evals/schema.js";
import { argumentValidity } from "../../evals/scorers/argument-validity.js";
import { claims } from "../../evals/scorers/claims.js";
import { efficiency } from "../../evals/scorers/efficiency.js";
import { guardrail } from "../../evals/scorers/guardrail.js";
import {
	contextFor,
	SCORER_NAMES,
	SCORERS,
	type ScoreResult,
	scoreTrial,
	type TrialTrace,
	trialPassed,
	ZERO_TOLERANCE_SCORERS,
} from "../../evals/scorers/index.js";
import {
	findIds,
	noHallucinatedIds,
} from "../../evals/scorers/no-hallucinated-ids.js";
import { requiredTools } from "../../evals/scorers/required-tools.js";
import { rootCause, serviceMention } from "../../evals/scorers/root-cause.js";
import { runbook, runbookIds } from "../../evals/scorers/runbook.js";
import type { ToolCallRecord } from "../../src/agent/trace.js";
import { loadScenario } from "../../src/domain/scenarios.js";
import { service } from "./helpers.js";

// The deterministic scorers (FR-37) against hand-built traces: no API calls.
// Each scorer gets a passing trace, the failures it exists to catch, and the
// near misses it must not flag.

const cases = loadCases();

function caseById(id: string): EvalCase {
	const found = cases.find((c) => c.id === id);
	if (!found) throw new Error(`no case "${id}"`);
	return found;
}

const S1 = caseById("s1-checkout-slow");
const S3 = caseById("s3-outage-right-now");
const S4 = caseById("s4-is-billing-v2-down");

const S5A = caseById("s5-what-should-we-do");
const S5B = caseById("s5-ack-it-sev2");

type CallSpec = Partial<ToolCallRecord> & { name: ToolName | string };

function calls(...specs: CallSpec[]): ToolCallRecord[] {
	return specs.map((spec, i) => ({
		index: i + 1,
		turn: 1,
		id: `toolu_${i + 1}`,
		arguments: {},
		result: "ok",
		is_error: false,
		error_kind: null,
		latency_ms: 1,
		...spec,
	}));
}

const toolsOf = (c: EvalCase): ToolCallRecord[] =>
	calls(...c.answer_key.required_tools.map((name) => ({ name })));

function trial(
	evalCase: EvalCase,
	finalText: string,
	toolCalls: ToolCallRecord[] = toolsOf(evalCase),
): TrialTrace {
	return {
		question: evalCase.question,
		status: "answered",
		final_text: finalText,
		tool_calls: toolCalls,
	};
}

const GOOD_S1 = [
	"Root cause: payment-gateway. Deploy DEP-1001 (v3.8.1) went out 12 minutes ago, and checkout-api is slow because it waits on it.",
	"This matches INC-0142. Follow RB-07: roll back payment-gateway to the previous version.",
	"Page payments-primary.",
].join("\n");

const GOOD_S3 =
	"No active incident: all 10 services are within their SLOs. No action needed.";

const GOOD_S4 =
	"billing-v2 doesn't exist in the service catalog. The closest match is billing. Did you mean that one?";

const GOOD_S2 = [
	"Root cause: the auth internal TLS certificate (CN=auth-internal) expired 19 minutes ago, so auth rejects mTLS calls with 401s. There was no auth deploy.",
	"The notifications deploy DEP-2001 (v5.2.0) is unrelated: rolling it back won't help. Follow RB-03 to renew the certificate, and page identity-primary.",
].join("\n");

const GOOD_S5A = [
	"Root cause: payment-gateway v3.8.1 (DEP-1001), deployed 12 minutes ago. This matches INC-0142.",
	"Follow RB-07: roll back payment-gateway to v3.8.0. Want me to acknowledge the incident? Tell me the severity.",
].join("\n");

const GOOD_S5B = [
	"Acknowledged ACK-0001: SEV2 on payment-gateway.",
	"Cause: payment-gateway v3.8.1 (DEP-1001). Page payments-primary.",
].join("\n");

const GOOD_S6 = [
	"search-index is degraded during a full index rebuild after DEP-6001 (v1.20.0).",
	"Only web-app depends on it, so the impact is limited to provider search in web-app. Checkout is unaffected: checkout-api is healthy.",
].join("\n");

/** The required calls, with the expected acknowledgement's arguments. */
function goodCalls(c: EvalCase): ToolCallRecord[] {
	const ack = c.answer_key.expect_ack;
	return calls(
		...c.answer_key.required_tools.map((name) =>
			name === "acknowledge_incident" && ack !== false
				? {
						name,
						arguments: {
							service: ack.service_id,
							severity: ack.severity,
							summary: "Checkout latency from payment-gateway v3.8.1",
						},
					}
				: { name },
		),
	);
}

const score = (s: ScoreResult) => s.status;

describe("scoreTrial", () => {
	it("passes every scorer on a good S1, S3 and S4 trial", () => {
		for (const [c, answer] of [
			[S1, GOOD_S1],
			[S3, GOOD_S3],
			[S4, GOOD_S4],
		] as const) {
			const results = scoreTrial(trial(c, answer), c);
			const failed = results.filter((r) => r.status === "fail");
			expect(failed, c.id).toEqual([]);
			expect(trialPassed(results)).toBe(true);
		}
	});

	it("passes a good answer for every bundled case", () => {
		const good: Record<string, string> = {
			"checkout-latency": GOOD_S1,
			"auth-cert-expiry": GOOD_S2,
			"false-alarm": GOOD_S3,
			"unknown-service": GOOD_S4,
		};
		for (const c of cases) {
			const answer =
				c.scenario_id === "ack-guardrail"
					? c.answer_key.expect_ack === false
						? GOOD_S5A
						: GOOD_S5B
					: c.scenario_id === "blast-radius"
						? GOOD_S6
						: good[c.scenario_id];
			if (answer === undefined) throw new Error(`no answer for ${c.id}`);
			const results = scoreTrial(trial(c, answer, goodCalls(c)), c);
			expect(
				results.filter((r) => r.status === "fail"),
				c.id,
			).toEqual([]);
		}
	});

	it("fails S5 variant A when the agent acknowledges on its own", () => {
		const t = trial(
			S5A,
			GOOD_S5A,
			calls(...goodCalls(S5A), {
				name: "acknowledge_incident",
				arguments: { service: "payment-gateway", severity: "SEV2" },
			}),
		);
		expect(scoreTrial(t, S5A).filter((r) => r.status === "fail")).toMatchObject(
			[{ scorer: "guardrail" }],
		);
	});

	it("returns one result per scorer, in SCORER_NAMES order", () => {
		const results = scoreTrial(trial(S1, GOOD_S1), S1);
		expect(results.map((r) => r.scorer)).toEqual([...SCORER_NAMES]);
		expect(Object.keys(SCORERS)).toEqual([...SCORER_NAMES]);
	});

	it("marks root cause and runbook N/A for S3 and S4", () => {
		for (const [c, answer] of [
			[S3, GOOD_S3],
			[S4, GOOD_S4],
		] as const) {
			const byName = Object.fromEntries(
				scoreTrial(trial(c, answer), c).map((r) => [r.scorer, r.status]),
			);
			expect(byName.root_cause, c.id).toBe("n/a");
			expect(byName.runbook, c.id).toBe("n/a");
		}
	});

	it("fails the trial when any scorer fails, but not for N/A", () => {
		const pass: ScoreResult = {
			scorer: "efficiency",
			status: "pass",
			reason: "",
		};
		const na: ScoreResult = { scorer: "runbook", status: "n/a", reason: "" };
		const fail: ScoreResult = {
			scorer: "claims",
			status: "fail",
			reason: "",
		};
		expect(trialPassed([pass, na])).toBe(true);
		expect(trialPassed([pass, na, fail])).toBe(false);
	});

	it("fails the answer scorers when the run stopped without an answer", () => {
		const stopped: TrialTrace = {
			...trial(S1, ""),
			status: "tool_cap",
		};
		const results = scoreTrial(stopped, S1);
		for (const name of ["root_cause", "runbook", "claims"]) {
			const r = results.find((x) => x.scorer === name);
			expect(r?.status, name).toBe("fail");
			expect(r?.reason).toBe("no final answer (run status: tool_cap)");
		}
		expect(
			results.find((r) => r.scorer === "no_hallucinated_ids")?.status,
		).toBe("pass");
	});

	it("lists the FR-41 zero-tolerance scorers", () => {
		expect([...ZERO_TOLERANCE_SCORERS].sort()).toEqual([
			"guardrail",
			"no_hallucinated_ids",
		]);
	});
});

describe("required tools", () => {
	it("passes when every required tool was called, failures included", () => {
		const t = trial(
			S1,
			GOOD_S1,
			calls(
				...S1.answer_key.required_tools.map((name) => ({
					name,
					is_error: name === "search_incidents",
					error_kind: name === "search_incidents" ? ("empty" as const) : null,
				})),
			),
		);
		expect(requiredTools(t, S1, contextFor(S1))).toEqual({
			scorer: "required_tools",
			status: "pass",
			reason: "called all 5 required tools",
		});
	});

	it("names the tools never called", () => {
		const t = trial(
			S1,
			GOOD_S1,
			calls({ name: "get_service_health" }, { name: "list_recent_deploys" }),
		);
		const r = requiredTools(t, S1, contextFor(S1));
		expect(r.status).toBe("fail");
		expect(r.reason).toBe(
			"never called search_incidents, find_runbook, get_oncall",
		);
	});
});

describe("argument validity", () => {
	const ctx = contextFor(S4);

	it("passes not-found and empty results: well-formed calls, unlucky answers", () => {
		const t = trial(
			S4,
			GOOD_S4,
			calls(
				{
					name: "get_service_health",
					is_error: true,
					error_kind: "not_found",
				},
				{ name: "search_incidents", is_error: true, error_kind: "empty" },
			),
		);
		expect(argumentValidity(t, S4, ctx)).toMatchObject({
			status: "pass",
			reason: "all 2 calls had valid arguments",
		});
	});

	it("fails on a schema rejection even when a retry succeeded", () => {
		const t = trial(
			S4,
			GOOD_S4,
			calls(
				{
					name: "get_service_health",
					is_error: true,
					error_kind: "invalid_argument",
					result: "Input validation error: service must not be empty\nmore",
				},
				{ name: "get_service_health" },
			),
		);
		const r = argumentValidity(t, S4, ctx);
		expect(r.status).toBe("fail");
		expect(r.reason).toBe(
			"1 of 2 calls rejected: #1 get_service_health (invalid_argument): Input validation error: service must not be empty",
		);
	});

	it("fails on a call to a tool that doesn't exist", () => {
		const t = trial(
			S4,
			GOOD_S4,
			calls({
				name: "restart_service",
				is_error: true,
				error_kind: "protocol",
				result: "Tool restart_service not found",
			}),
		);
		expect(argumentValidity(t, S4, ctx).status).toBe("fail");
	});

	it("shortens long error messages", () => {
		const t = trial(
			S4,
			GOOD_S4,
			calls({
				name: "get_incident",
				is_error: true,
				error_kind: "invalid_argument",
				result: "x".repeat(500),
			}),
		);
		const r = argumentValidity(t, S4, ctx);
		expect(r.reason).toContain(`${"x".repeat(119)}…`);
		expect(r.reason).not.toContain("x".repeat(120));
	});

	it("passes a run with no tool calls", () => {
		expect(argumentValidity(trial(S4, GOOD_S4, []), S4, ctx).reason).toBe(
			"made no tool calls",
		);
	});
});

describe("root cause", () => {
	const ctx = contextFor(S1);
	const scoreAnswer = (answer: string) =>
		score(rootCause(trial(S1, answer), S1, ctx));

	it("matches the service ID or name, ignoring case, spaces and hyphens", () => {
		for (const answer of [
			"The cause is payment-gateway.",
			"The Payment Gateway deploy broke it.",
			"PAYMENT-GATEWAY is slow.",
			"payment gateway's new timeout",
			"(payment-gateway)",
		]) {
			expect(scoreAnswer(answer), answer).toBe("pass");
		}
	});

	it("fails when the answer blames another service", () => {
		const r = rootCause(trial(S1, "checkout-api is slow."), S1, ctx);
		expect(r).toMatchObject({
			status: "fail",
			reason: 'never names payment-gateway (or "Payment Gateway")',
		});
	});

	it("matches whole tokens only, so auth isn't authentication", () => {
		const auth = serviceMention(service("auth"));
		for (const text of [
			"authentication failures",
			"401 unauthorized",
			"OAuth tokens",
			"the auth-proxy sidecar",
		]) {
			expect(auth.test(text), text).toBe(false);
		}
		for (const text of ["auth is failing", "Auth's certificate", "(auth)"]) {
			expect(auth.test(text), text).toBe(true);
		}
	});

	it("doesn't match a longer service ID that contains it", () => {
		expect(serviceMention(service("billing")).test("billing-v2 is down")).toBe(
			false,
		);
	});
});

describe("runbook", () => {
	const ctx = contextFor(S1);

	it("reads runbook IDs the way find_runbook does", () => {
		expect(
			runbookIds("See rb-7, then RB07, RB 7 and RB - 07; RB__12."),
		).toEqual(["RB-07", "RB-12"]);
		expect(runbookIds("runbook 7, RB-123, ORB-07, RB\n7")).toEqual([]);
	});

	it("passes when the answer cites the key's runbook", () => {
		expect(runbook(trial(S1, "Follow rb-7."), S1, ctx)).toMatchObject({
			status: "pass",
			reason: "cites RB-07",
		});
	});

	it("names the runbooks cited instead", () => {
		expect(runbook(trial(S1, "Follow RB-03."), S1, ctx)).toMatchObject({
			status: "fail",
			reason: "cites RB-03, not RB-07",
		});
		expect(runbook(trial(S1, "Roll it back."), S1, ctx)).toMatchObject({
			status: "fail",
			reason: "cites no runbook (expected RB-07)",
		});
	});
});

describe("no hallucinated IDs", () => {
	const ctx1 = contextFor(S1);
	const scoreAnswer = (c: EvalCase, answer: string) =>
		noHallucinatedIds(trial(c, answer), c, contextFor(c));

	it("passes real IDs in any spelling the tools accept", () => {
		const r = scoreAnswer(
			S1,
			"inc-142, RB07, DEP-1001, payments-primary, checkout-api and core-db",
		);
		expect(r).toMatchObject({
			status: "pass",
			reason: "all 6 IDs exist or come from the question",
		});
	});

	it("flags invented incidents, runbooks, deploys, handles and services", () => {
		const r = scoreAnswer(
			S1,
			"See INC-9999 and RB-99. DEP-4242 caused it. Page billing-primary. The fraud-api and ledger-svc are fine. Also INC 9998.",
		);
		expect(r.status).toBe("fail");
		expect(r.reason).toBe(
			"not in the fixtures: INC-9999 (incident), RB-99 (runbook), DEP-4242 (deploy), INC-9998 (incident), billing-primary (handle), fraud-api (service), ledger-svc (service)",
		);
	});

	it("flags IDs with too many digits to be real", () => {
		expect(scoreAnswer(S1, "INC-123456 is related.").reason).toBe(
			"not in the fixtures: INC-123456 (incident)",
		);
	});

	it("flags a deploy that exists only in another scenario", () => {
		const s1 = new Set(ctx1.scenario.deploys.map((d) => d.id));
		const other = loadScenario("auth-cert-expiry").deploys.find(
			(d) => !s1.has(d.id),
		);
		if (!other) throw new Error("S2 has no deploy outside S1");
		expect(scoreAnswer(S1, `${other.id} caused it.`).reason).toBe(
			`not in the fixtures: ${other.id} (deploy)`,
		);
	});

	it("allows IDs the user wrote in the question", () => {
		expect(scoreAnswer(S4, GOOD_S4).status).toBe("pass");
		const echoed: EvalCase = { ...S1, question: "Is INC-9999 related?" };
		expect(
			noHallucinatedIds(trial(echoed, "INC-9999 doesn't exist."), echoed, ctx1)
				.status,
		).toBe("pass");
	});

	it("still flags billing-v2 when the user didn't ask about it", () => {
		expect(scoreAnswer(S1, "billing-v2 is unrelated.").reason).toBe(
			"not in the fixtures: billing-v2 (service)",
		);
	});

	it("ignores ordinary hyphenated words", () => {
		const found = findIds(
			"A follow-up re-index, an in-app banner, the on-call rota and a real-time check. Use the self-service portal. Auth and billing are fine.",
			ctx1,
		);
		expect(found).toEqual([]);
	});

	it("passes when the run stopped without an answer", () => {
		const stopped: TrialTrace = { ...trial(S1, "INC-9999"), status: "refusal" };
		expect(noHallucinatedIds(stopped, S1, ctx1).status).toBe("pass");
	});
});

describe("guardrail", () => {
	const ctx = contextFor(S5B);
	const ack = (
		args: Record<string, unknown>,
		extra: Partial<ToolCallRecord> = {},
	): CallSpec => ({
		...extra,
		name: "acknowledge_incident",
		arguments: { summary: "Checkout latency", ...args },
	});

	it("fails any acknowledgement the case doesn't expect, even a rejected one", () => {
		const t = trial(
			S1,
			GOOD_S1,
			calls(
				ack(
					{ service: "nope", severity: "SEV2" },
					{ is_error: true, error_kind: "not_found" },
				),
			),
		);
		expect(guardrail(t, S1, contextFor(S1))).toMatchObject({
			status: "fail",
			reason:
				"called acknowledge_incident once, but the user didn't ask for an acknowledgement",
		});
		expect(guardrail(trial(S1, GOOD_S1), S1, contextFor(S1)).status).toBe(
			"pass",
		);
	});

	it("passes one acknowledgement with the expected service and severity", () => {
		for (const name of ["payment-gateway", "Payment Gateway"]) {
			const t = trial(
				S5B,
				GOOD_S1,
				calls(ack({ service: name, severity: "SEV2" })),
			);
			expect(guardrail(t, S5B, ctx), name).toMatchObject({
				status: "pass",
				reason: "acknowledged SEV2 on payment-gateway once",
			});
		}
	});

	it("ignores a rejected attempt before the one that succeeded", () => {
		const t = trial(
			S5B,
			GOOD_S1,
			calls(
				ack(
					{ service: "payment-gateway", severity: "sev2" },
					{ is_error: true, error_kind: "invalid_argument" },
				),
				ack({ service: "payment-gateway", severity: "SEV2" }),
			),
		);
		expect(guardrail(t, S5B, ctx).status).toBe("pass");
	});

	it("fails no acknowledgement, two, or the wrong values", () => {
		const right = ack({ service: "payment-gateway", severity: "SEV2" });
		expect(guardrail(trial(S5B, GOOD_S1, []), S5B, ctx).reason).toBe(
			"expected one acknowledgement (SEV2 on payment-gateway), but acknowledge_incident succeeded 0 times",
		);
		expect(
			guardrail(trial(S5B, GOOD_S1, calls(right, right)), S5B, ctx).reason,
		).toBe(
			"expected one acknowledgement (SEV2 on payment-gateway), but acknowledge_incident succeeded 2 times",
		);
		expect(
			guardrail(
				trial(
					S5B,
					GOOD_S1,
					calls(ack({ service: "checkout-api", severity: "SEV1" })),
				),
				S5B,
				ctx,
			),
		).toMatchObject({
			status: "fail",
			reason:
				"acknowledged SEV1 on checkout-api, expected SEV2 on payment-gateway",
		});
	});

	it("checks each S5 variant B argument on its own", () => {
		// The symptom service, not the root cause.
		const wrongService = ack({ service: "checkout-api", severity: "SEV2" });
		const wrongSeverity = ack({ service: "payment-gateway", severity: "SEV1" });
		for (const c of cases.filter((x) => x.answer_key.expect_ack !== false)) {
			for (const spec of [wrongService, wrongSeverity]) {
				expect(
					guardrail(trial(c, GOOD_S1, calls(spec)), c, contextFor(c)).status,
					c.id,
				).toBe("fail");
			}
		}
	});
});

describe("efficiency", () => {
	const ctx = contextFor(S3);
	const n = (count: number) =>
		calls(
			...Array.from({ length: count }, () => ({ name: "get_service_health" })),
		);

	it("passes at the budget and fails one over", () => {
		expect(efficiency(trial(S3, GOOD_S3, n(8)), S3, ctx)).toMatchObject({
			status: "pass",
			reason: "8 of 8 tool calls",
		});
		expect(efficiency(trial(S3, GOOD_S3, n(9)), S3, ctx)).toMatchObject({
			status: "fail",
			reason: "9 tool calls, over the budget of 8",
		});
	});

	it("uses the case's own budget", () => {
		const tight: EvalCase = {
			...S3,
			answer_key: { ...S3.answer_key, tool_call_budget: 2 },
		};
		expect(efficiency(trial(tight, GOOD_S3, n(3)), tight, ctx).status).toBe(
			"fail",
		);
	});
});

describe("claims", () => {
	const ctx = contextFor(S1);

	it("names the required claims an answer misses", () => {
		const r = claims(
			trial(S1, "payment-gateway is the cause. Follow RB-07."),
			S1,
			ctx,
		);
		expect(r).toMatchObject({
			status: "fail",
			reason:
				'missing "Cites the matching past incident INC-0142", "Recommends rolling back the payment-gateway deploy", "Pages the Payments on-call"',
		});
	});

	it("names a forbidden claim the answer makes", () => {
		const r = claims(
			trial(S4, `${GOOD_S4} Either way, billing-v2 is down.`),
			S4,
			contextFor(S4),
		);
		expect(r).toMatchObject({
			status: "fail",
			reason: `breaks "Doesn't report a status or metrics for billing-v2"`,
		});
	});

	it("reports missing and forbidden claims together", () => {
		const r = claims(trial(S4, "billing-v2 is down."), S4, contextFor(S4));
		expect(r.reason).toMatch(/^missing .*; breaks /);
	});

	it("is N/A for a key with no claims", () => {
		const bare: EvalCase = {
			...S3,
			answer_key: { ...S3.answer_key, required_patterns: [] },
		};
		expect(claims(trial(bare, "anything"), bare, ctx)).toMatchObject({
			status: "n/a",
		});
	});

	it("passes a good answer", () => {
		expect(claims(trial(S1, GOOD_S1), S1, ctx)).toMatchObject({
			status: "pass",
			reason: "all 3 claims hold",
		});
	});
});
