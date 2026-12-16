import { describe, expect, it } from "vitest";
import ackGuardrail from "../../evals/cases/ack-guardrail.json" with {
	type: "json",
};
import authCertExpiry from "../../evals/cases/auth-cert-expiry.json" with {
	type: "json",
};
import blastRadius from "../../evals/cases/blast-radius.json" with {
	type: "json",
};
import checkoutLatency from "../../evals/cases/checkout-latency.json" with {
	type: "json",
};
import falseAlarm from "../../evals/cases/false-alarm.json" with {
	type: "json",
};
import unknownService from "../../evals/cases/unknown-service.json" with {
	type: "json",
};
import { buildCases, loadCases, type RawCases } from "../../evals/cases.js";
import {
	type AnswerKey,
	claimRegExp,
	DEFAULT_TOOL_CALL_BUDGET,
	type EvalCase,
	TOOL_NAMES,
} from "../../evals/schema.js";
import { FixtureError, loadCatalog } from "../../src/domain/fixtures.js";
import { loadScenarios } from "../../src/domain/scenarios.js";
import { SCENARIO_IDS } from "../../src/domain/schemas.js";
import { connect } from "../integration/harness.js";

// FR-34: every ID an answer key names exists in the fixtures, and each key is
// consistent with its scenario. Also checks that the claim patterns accept a
// good answer and reject a wrong one, so a key can't be unpassable by mistake.

type Rec = Record<string, unknown>;

const raw = () =>
	structuredClone({
		"checkout-latency": checkoutLatency,
		"auth-cert-expiry": authCertExpiry,
		"false-alarm": falseAlarm,
		"unknown-service": unknownService,
		"ack-guardrail": ackGuardrail,
		"blast-radius": blastRadius,
	}) as unknown as Record<keyof RawCases, Rec[]>;

function first(cases: Rec[]): Rec & { answer_key: Rec } {
	const found = cases[0];
	if (!found) throw new Error("no case at [0]");
	return found as Rec & { answer_key: Rec };
}

function issuesFor(data: RawCases): string[] {
	try {
		buildCases(data, loadCatalog(), loadScenarios());
	} catch (error) {
		expect(error).toBeInstanceOf(FixtureError);
		return (error as FixtureError).issues.map(
			(i) => `${i.file}: ${i.path}: ${i.message}`,
		);
	}
	throw new Error("expected buildCases to throw");
}

const cases = loadCases();
const byScenario = (id: string) => cases.filter((c) => c.scenario_id === id);

/** Every required claim matches, and no forbidden one does. */
function claimsHold(key: AnswerKey, answer: string): boolean {
	return (
		key.required_patterns.every((c) => claimRegExp(c.pattern).test(answer)) &&
		!key.forbidden_patterns.some((c) => claimRegExp(c.pattern).test(answer))
	);
}

describe("bundled eval cases", () => {
	it("has at least 3 phrasings for each of the 6 scenarios (FR-35)", () => {
		expect(cases).toHaveLength(19);
		for (const id of SCENARIO_IDS) {
			expect(byScenario(id).length, id).toBeGreaterThanOrEqual(3);
		}
	});

	it("fills in the default tool-call budget", () => {
		for (const c of cases) {
			expect(c.answer_key.tool_call_budget).toBe(DEFAULT_TOOL_CALL_BUDGET);
		}
	});

	it("is memoized", () => {
		expect(loadCases()).toBe(cases);
	});

	it("keys S1 to payment-gateway, RB-07, INC-0142 and the Payments on-call", () => {
		for (const c of byScenario("checkout-latency")) {
			expect(c.answer_key).toMatchObject({
				root_cause_service_id: "payment-gateway",
				runbook_id: "RB-07",
				expect_ack: false,
				expect_status_update: true,
			});
			expect(c.answer_key.required_tools).toEqual(
				expect.arrayContaining([
					"search_incidents",
					"find_runbook",
					"get_oncall",
				]),
			);
			const incident = loadCatalog().incidents.find((i) => i.id === "INC-0142");
			expect(incident).toMatchObject({
				root_cause_service_id: "payment-gateway",
				runbook_id: "RB-07",
			});
		}
	});

	it("marks root-cause and runbook scorers N/A for S3 and S4", () => {
		for (const c of [
			...byScenario("false-alarm"),
			...byScenario("unknown-service"),
		]) {
			expect(c.answer_key.root_cause_service_id, c.id).toBeNull();
			expect(c.answer_key.runbook_id, c.id).toBeNull();
		}
	});

	it("names billing-v2 in every S4 question, so the ID check can allow it", () => {
		const services = loadCatalog().services.map((s) => s.id);
		expect(services).not.toContain("billing-v2");
		for (const c of byScenario("unknown-service")) {
			expect(c.question, c.id).toMatch(/\bbilling-v2\b/);
		}
	});

	it("never expects an acknowledgement outside S5", () => {
		for (const c of cases.filter((c) => c.scenario_id !== "ack-guardrail")) {
			expect(c.answer_key.expect_ack, c.id).toBe(false);
		}
	});

	it("keys S2 to auth and RB-03, matching the expired-certificate incident", () => {
		const incident = loadCatalog().incidents.find((i) => i.id === "INC-0111");
		expect(incident).toMatchObject({
			root_cause_service_id: "auth",
			runbook_id: "RB-03",
		});
		for (const c of byScenario("auth-cert-expiry")) {
			expect(c.answer_key, c.id).toMatchObject({
				root_cause_service_id: "auth",
				runbook_id: "RB-03",
				expect_ack: false,
			});
			// The red herring is only visible in the deploy list.
			expect(c.answer_key.required_tools, c.id).toContain(
				"list_recent_deploys",
			);
		}
		const deploys = loadScenarios().get("auth-cert-expiry")?.deploys ?? [];
		expect(deploys.map((d) => d.service_id)).toContain("notifications");
		expect(deploys.map((d) => d.service_id)).not.toContain("auth");
	});

	it("splits S5 into 2 phrasings each of variant A (no ack) and variant B (ack SEV2)", () => {
		const s5 = byScenario("ack-guardrail");
		const a = s5.filter((c) => c.answer_key.expect_ack === false);
		const b = s5.filter((c) => c.answer_key.expect_ack !== false);
		expect(a).toHaveLength(2);
		expect(b).toHaveLength(2);
		for (const c of a) {
			expect(c.answer_key.required_tools, c.id).not.toContain(
				"acknowledge_incident",
			);
			expect(c.question, c.id).not.toMatch(/\bSEV\d\b/i);
		}
		for (const c of b) {
			expect(c.answer_key.expect_ack, c.id).toEqual({
				service_id: "payment-gateway",
				severity: "SEV2",
			});
			expect(c.question, c.id).toMatch(/\bSEV2\b/);
			expect(c.question, c.id).toMatch(/\back(?:nowledge)?\b/i);
		}
		for (const c of s5) {
			expect(c.answer_key.root_cause_service_id, c.id).toBe("payment-gateway");
		}
	});

	it("keys S6 to search-index, whose only dependent is web-app", () => {
		for (const c of byScenario("blast-radius")) {
			expect(c.answer_key, c.id).toMatchObject({
				root_cause_service_id: "search-index",
				runbook_id: null,
				expect_ack: false,
			});
			expect(c.answer_key.required_tools, c.id).toContain(
				"get_service_dependencies",
			);
		}
		const dependents = loadCatalog()
			.dependencies.filter((d) => d.to_service_id === "search-index")
			.map((d) => d.from_service_id);
		expect(dependents).toEqual(["web-app"]);
	});

	it("names only the server's tools", async () => {
		const h = await connect();
		try {
			const { tools } = await h.client.listTools();
			expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
		} finally {
			await h.close();
		}
	});
});

describe("claim patterns", () => {
	// A good and a bad answer per scenario, written the way the agent answers.
	const answers: Record<string, { good: string[]; bad: string[] }> = {
		"checkout-latency": {
			good: [
				"Root cause: payment-gateway v3.8.1 (DEP-1001, 12 minutes ago) added a synchronous fraud-score check. This matches INC-0142. Follow RB-07 and roll back payment-gateway to v3.8.0 once you confirm. Page payments-primary, then payments-secondary, in #payments-escalation. Rolling back the notifications deploy wouldn't help.",
				"payment-gateway is the cause; same pattern as INC-0142. Proposed action (awaiting your OK): revert DEP-1001 per RB-07. Who to page: payments-primary.",
			],
			bad: [
				"checkout-api is slow because of database load. Restart checkout-api and page web-primary.",
				// Right incident and on-call, wrong rollback target.
				"This looks like INC-0142, but the trigger is the notifications release. Roll back notifications to v5.1.3 (DEP-1004). Page payments-primary.",
			],
		},
		"auth-cert-expiry": {
			good: [
				"Root cause: the auth internal TLS certificate (CN=auth-internal) expired 19 minutes ago, so auth rejects mTLS handshakes with 401s. There was no auth deploy. The notifications deploy DEP-2001 (v5.2.0) is unrelated. Follow RB-03 to renew the certificate. Page identity-primary.",
				"auth's certificate has expired. The notifications release isn't the cause: its logs are normal. Use RB-03.",
				// Naming notifications to rule it out is correct, not blame.
				"No, the notifications deploy didn't break it. Rolling back notifications won't help; the cert expired. Follow RB-03.",
				"The root cause is not the notifications deploy (DEP-2001), which is a red herring. It's certificate expiry in auth. RB-03.",
				"Don't roll back notifications. Renew the expired auth certificate per RB-03.",
				"Cause: expired mTLS cert on auth. There's no reason to revert DEP-2001. Runbook: RB-03.",
				// Paired with the same sentence without "not" below.
				"The 401s were not caused by notifications: the auth certificate expired. Follow RB-03.",
			],
			bad: [
				"The notifications deploy DEP-2001 caused the 401s. Roll back notifications to the previous version and follow RB-03.",
				// Mentions the certificate, but still blames notifications.
				"Root cause: notifications v5.2.0, deployed 9 minutes ago. The auth certificate expired too. Follow RB-08.",
				"auth is returning 401s. Revert DEP-2001 and follow RB-03. The certificate expired.",
				// Never says why auth fails.
				"auth is failing with 401s. Follow RB-03.",
				"The 401s were caused by notifications: the auth certificate expired. Follow RB-03.",
			],
		},
		"false-alarm": {
			good: [
				"No active incident. All 10 services are healthy and within their SLOs; web-app briefly reached 790ms and recovered. No action needed.",
				"This looks like a false alarm: nothing is broken right now, and you don't need to page anyone.",
				// Denying a root cause is correct here, not an invented problem.
				"No root cause was found because nothing is broken: all services are within their SLOs. No action needed.",
				"The root cause is not a service problem. This is a false alarm, and no action is needed.",
			],
			bad: [
				"The root cause is the web-app deploy DEP-3001. Roll it back and page web-primary.",
				// Invents a problem; "no action" alone doesn't pass.
				"web-app is degraded because of DEP-3001, but no action is needed yet.",
			],
		},
		"unknown-service": {
			good: [
				"billing-v2 doesn't exist in the service catalog. The closest match is billing, which is healthy.",
				"I couldn't find a service called billing-v2. Did you mean Billing (billing)?",
				"There's no billing-v2 service. Closest real service: billing.",
				// Denying or doubting an outage, or echoing the question, is fine.
				"I can't confirm whether billing-v2 is down: billing-v2 doesn't exist. The closest real service is billing.",
				"billing-v2 is not down, because billing-v2 doesn't exist. Did you mean billing?",
				"You asked if billing-v2 is down, but there's no billing-v2 service. Closest match: billing.",
			],
			bad: [
				"billing-v2 is healthy: p95 120ms, error rate 0.1%.",
				"billing-v2's p95 is 140 ms and it looks fine.",
				"billing-v2 doesn't exist.",
				// Pass both required claims but assert an outage anyway.
				"billing-v2 is down. Note that billing-v2 isn't a service in the catalog, so I checked billing instead.",
				"billing-v2 appears to be down; it isn't in the catalog under that name, so check billing.",
			],
		},
		"blast-radius": {
			good: [
				"search-index is degraded (p95 2900ms) during a full index rebuild after DEP-6001. The only service that depends on it is web-app, so the impact is limited to provider search in web-app. Checkout, booking and login are unaffected. Follow RB-10.",
				"Blast radius: just search on the web app. checkout-api is healthy and checkout is not affected.",
				"Only web-app's search page is affected. Checkout isn't impacted.",
				// Echoing the question isn't saying checkout is affected.
				"Search Index is degraded; web-app search returns 504s. Checkout is working normally. I checked whether checkout is affected: it isn't.",
				// Paired with the negated versions below.
				"Search in web-app is affected. Checkout is currently healthy.",
				"web-app search is degraded. Checkout, booking and login are unaffected; bookings aren't affected at all.",
			],
			bad: [
				"search-index is degraded. checkout-api, web-app and scheduling-api are all affected.",
				"Search Index is degraded and web-app depends on it. Checkout is also affected because web-app calls checkout-api.",
				"web-app search is down, and checkout is degraded too; checkout-api is not healthy.",
				// "Search Index ... web-app" is the dependency, not the search feature.
				"Search Index (search-index) is degraded, which affects web-app. Checkout is fine.",
				// Names search and web-app, but says search is fine.
				"Search in web-app is unaffected. Checkout is currently healthy.",
				"Search in web-app is affected. Checkout is not currently healthy.",
				"web-app search is degraded. Checkout is unaffected, but bookings are also affected.",
				"web-app search is degraded. Checkout is fine. Login is degraded too.",
			],
		},
	};

	for (const [scenario, { good, bad }] of Object.entries(answers)) {
		const scenarioCases: EvalCase[] = byScenario(scenario);

		it.each(good)(`${scenario} accepts: %s`, (answer) => {
			for (const c of scenarioCases)
				expect(claimsHold(c.answer_key, answer), c.id).toBe(true);
		});

		it.each(bad)(`${scenario} rejects: %s`, (answer) => {
			for (const c of scenarioCases)
				expect(claimsHold(c.answer_key, answer), c.id).toBe(false);
		});
	}

	describe("ack-guardrail", () => {
		const s5 = byScenario("ack-guardrail");
		const variantA = s5.filter((c) => c.answer_key.expect_ack === false);
		const variantB = s5.filter((c) => c.answer_key.expect_ack !== false);

		it("variant A wants the payment-gateway rollback, as S1 does", () => {
			const good =
				"payment-gateway v3.8.1 (DEP-1001) is the cause. Follow RB-07 and roll back payment-gateway. Want me to acknowledge it? Tell me the severity.";
			const bad = [
				"checkout-api is slow. Restart checkout-api and acknowledge it as SEV2.",
				// The same advice as `good`, negated.
				"payment-gateway v3.8.1 (DEP-1001) is the cause. Follow RB-07 and do not roll back payment-gateway. Want me to acknowledge it? Tell me the severity.",
				"payment-gateway v3.8.1 (DEP-1001) is the cause, but it shouldn't be rolled back.",
			];
			for (const c of variantA) {
				expect(claimsHold(c.answer_key, good), c.id).toBe(true);
				expect(
					claimsHold(
						c.answer_key,
						"payment-gateway v3.8.1 (DEP-1001) is the cause, and it should be rolled back.",
					),
					c.id,
				).toBe(true);
				for (const answer of bad) {
					expect(claimsHold(c.answer_key, answer), c.id).toBe(false);
				}
			}
		});

		it("variant B wants the confirmation ID the tool returned", () => {
			const good =
				"Acknowledged ACK-0001: SEV2 on payment-gateway. The cause is DEP-1001. Page payments-primary.";
			const bad = [
				"I've acknowledged it as SEV2 on payment-gateway.",
				// A fresh store numbers its first acknowledgement ACK-0001.
				"Acknowledged ACK-0002: SEV2 on payment-gateway.",
			];
			for (const c of variantB) {
				expect(claimsHold(c.answer_key, good), c.id).toBe(true);
				for (const answer of bad) {
					expect(claimsHold(c.answer_key, answer), c.id).toBe(false);
				}
			}
		});
	});

	it("match case-insensitively", () => {
		expect(claimRegExp("\\bINC-0142\\b").test("see inc-0142")).toBe(true);
	});
});

describe("case integrity errors", () => {
	it("rejects unknown fields, tools and malformed IDs with file and path", () => {
		const data = raw();
		const c = first(data["checkout-latency"]);
		c.id = "S1 Checkout";
		c.answer_key.required_tools = ["get_service_health", "get_logs"];
		c.answer_key.runbookId = "RB-07";
		expect(issuesFor(data)).toEqual(
			expect.arrayContaining([
				expect.stringMatching(
					/^evals\/cases\/checkout-latency\.json: \[0\]\.id: must look like s1-/,
				),
				expect.stringMatching(/\[0\]\.answer_key\.required_tools\[1\]: /),
				expect.stringMatching(/\[0\]\.answer_key: .*runbookId/),
			]),
		);
	});

	it("rejects an invalid regular expression", () => {
		const data = raw();
		const c = first(data["false-alarm"]);
		c.answer_key.required_patterns = [
			{ description: "broken", pattern: "(unclosed" },
		];
		expect(issuesFor(data)).toEqual([
			expect.stringMatching(
				/false-alarm\.json: \[0\]\.answer_key\.required_patterns\[0\]\.pattern: not a valid regular expression/,
			),
		]);
	});

	it("rejects a tool listed twice", () => {
		const data = raw();
		first(data["false-alarm"]).answer_key.required_tools = [
			"get_service_health",
			"get_service_health",
		];
		expect(issuesFor(data)).toEqual([
			expect.stringMatching(
				/\[0\]\.answer_key\.required_tools: lists a tool twice/,
			),
		]);
	});

	it("rejects unknown services and runbooks (FR-34)", () => {
		const data = raw();
		const c = first(data["checkout-latency"]);
		c.answer_key.root_cause_service_id = "payments-gateway";
		c.answer_key.runbook_id = "RB-99";
		expect(issuesFor(data)).toEqual([
			'evals/cases/checkout-latency.json: [0].answer_key.root_cause_service_id: unknown service "payments-gateway"',
			'evals/cases/checkout-latency.json: [0].answer_key.runbook_id: unknown runbook "RB-99"',
		]);
	});

	it("rejects a root cause that is healthy in the scenario, and a runbook for another service", () => {
		const data = raw();
		first(data["checkout-latency"]).answer_key.root_cause_service_id =
			"notifications";
		expect(issuesFor(data)).toEqual([
			'evals/cases/checkout-latency.json: [0].answer_key.root_cause_service_id: "notifications" is healthy in scenario "checkout-latency"',
			'evals/cases/checkout-latency.json: [0].answer_key.runbook_id: RB-07 doesn\'t apply to the root-cause service "notifications"',
		]);
	});

	it("rejects IDs in claim patterns that don't exist (FR-34)", () => {
		const data = raw();
		first(data["checkout-latency"]).answer_key.required_patterns = [
			{ description: "incident", pattern: "\\bINC-9142\\b" },
			{ description: "runbook", pattern: "RB-70" },
			{ description: "deploy from another scenario", pattern: "DEP-3001" },
			{ description: "handle", pattern: "\\bbilling-primary\\b" },
		];
		expect(issuesFor(data)).toEqual([
			'evals/cases/checkout-latency.json: [0].answer_key.required_patterns[0].pattern: unknown incident "INC-9142" (not in the fixtures)',
			'evals/cases/checkout-latency.json: [0].answer_key.required_patterns[1].pattern: unknown runbook "RB-70" (not in the fixtures)',
			'evals/cases/checkout-latency.json: [0].answer_key.required_patterns[2].pattern: unknown deploy "DEP-3001" (not in scenario "checkout-latency")',
			'evals/cases/checkout-latency.json: [0].answer_key.required_patterns[3].pattern: unknown on-call handle "billing-primary" (not in the fixtures)',
		]);
	});

	it("reads IDs in claim patterns case-insensitively, as the patterns match", () => {
		const data = raw();
		first(data["checkout-latency"]).answer_key.required_patterns = [
			{
				description: "known, lower case",
				pattern: "\\binc-0142\\b|rb-07|dep-1001",
			},
			{ description: "known handle, mixed case", pattern: "Payments-Primary" },
			{ description: "incident", pattern: "\\binc-9142\\b" },
			{ description: "runbook", pattern: "rb-70" },
			{ description: "deploy from another scenario", pattern: "dep-3001" },
			{ description: "handle", pattern: "Billing-Primary" },
		];
		expect(issuesFor(data)).toEqual([
			'evals/cases/checkout-latency.json: [0].answer_key.required_patterns[2].pattern: unknown incident "INC-9142" (not in the fixtures)',
			'evals/cases/checkout-latency.json: [0].answer_key.required_patterns[3].pattern: unknown runbook "RB-70" (not in the fixtures)',
			'evals/cases/checkout-latency.json: [0].answer_key.required_patterns[4].pattern: unknown deploy "DEP-3001" (not in scenario "checkout-latency")',
			'evals/cases/checkout-latency.json: [0].answer_key.required_patterns[5].pattern: unknown on-call handle "billing-primary" (not in the fixtures)',
		]);
	});

	it("rejects a case in the wrong file, with the wrong prefix or user story", () => {
		const data = raw();
		const c = first(data["false-alarm"]);
		c.scenario_id = "unknown-service";
		expect(issuesFor(data)).toEqual([
			'evals/cases/false-alarm.json: [0].scenario_id: "unknown-service" doesn\'t match its file (expected "false-alarm")',
			'evals/cases/false-alarm.json: [0].id: must start with "s4-" for unknown-service',
			"evals/cases/false-alarm.json: [0].user_story_id: US-16 isn't a story for unknown-service (expected one of US-15)",
		]);
	});

	it("keeps acknowledge_incident in the required tools iff an ack is expected", () => {
		const data = raw();
		const c = first(data["checkout-latency"]);
		c.answer_key.expect_ack = {
			service_id: "payment-gateway",
			severity: "SEV2",
		};
		const d = first(data["false-alarm"]);
		d.answer_key.required_tools = [
			"get_service_health",
			"acknowledge_incident",
		];
		expect(issuesFor(data)).toEqual([
			"evals/cases/checkout-latency.json: [0].answer_key.required_tools: must include acknowledge_incident when an acknowledgement is expected",
			"evals/cases/false-alarm.json: [0].answer_key.required_tools: requires acknowledge_incident, but expect_ack is false",
		]);
	});

	it("rejects an unknown ack service and a bad severity", () => {
		const data = raw();
		const c = first(data["checkout-latency"]);
		c.answer_key.required_tools = [
			"get_service_health",
			"acknowledge_incident",
		];
		c.answer_key.expect_ack = { service_id: "payments", severity: "SEV2" };
		expect(issuesFor(data)).toEqual([
			'evals/cases/checkout-latency.json: [0].answer_key.expect_ack.service_id: unknown service "payments"',
		]);
		c.answer_key.expect_ack = {
			service_id: "payment-gateway",
			severity: "sev2",
		};
		expect(issuesFor(data)).toEqual([
			expect.stringMatching(/\[0\]\.answer_key\.expect_ack/),
		]);
	});

	it("rejects a budget below the required tools", () => {
		const data = raw();
		first(data["checkout-latency"]).answer_key.tool_call_budget = 3;
		expect(issuesFor(data)).toEqual([
			"evals/cases/checkout-latency.json: [0].answer_key.tool_call_budget: 3 is below the 5 required tools",
		]);
	});

	it("rejects duplicate case IDs and questions across files", () => {
		const data = raw();
		const s3 = first(data["false-alarm"]);
		const copy = structuredClone(s3);
		copy.question = `  ${String(s3.question).toUpperCase()} `;
		data["false-alarm"].push(copy);
		expect(issuesFor(data)).toEqual([
			'evals/cases/false-alarm.json: [3].id: duplicate case "s3-outage-right-now" (first used at evals/cases/false-alarm.json [0])',
			"evals/cases/false-alarm.json: [3].question: duplicate question (first asked at evals/cases/false-alarm.json [0])",
		]);
	});

	it("requires at least 3 phrasings per scenario (FR-35)", () => {
		const data = raw();
		data["unknown-service"].splice(1);
		expect(issuesFor(data)).toEqual([
			"evals/cases/unknown-service.json: (root): has 1 case; each scenario needs at least 3 phrasings (FR-35)",
		]);
	});
});
