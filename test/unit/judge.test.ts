import { describe, expect, it } from "vitest";
import { loadCases } from "../../evals/cases.js";
import { SpendLimitError } from "../../evals/ledger.js";
import type { EvalCase } from "../../evals/schema.js";
import { contextFor, type TrialTrace } from "../../evals/scorers/index.js";
import {
	buildJudgeRequest,
	gradeVerdict,
	internalIds,
	JUDGE_MODEL,
	JUDGE_SCORER_NAME,
	judgeFacts,
	judgeStatusUpdate,
	parseVerdict,
	updateBlock,
	VERDICT_JSON_SCHEMA,
	type Verdict,
	VerdictSchema,
	wordCount,
} from "../../evals/scorers/judge.js";
import { message, scripted, text } from "../integration/agent-fakes.js";

// The status-update judge (FR-38) with a scripted Claude client: no API
// calls. The model's part (finding and scoring the update) is faked; the
// code's part (the quote, word count and ID checks, and every way the
// judge's request can go wrong) is tested for real.

const cases = loadCases();
const caseById = (id: string): EvalCase => {
	const found = cases.find((c) => c.id === id);
	if (!found) throw new Error(`no case "${id}"`);
	return found;
};
const S1 = caseById("s1-p95-alert-status-update");
const S3 = caseById("s3-outage-right-now");
const context = contextFor(S1);

const UPDATE =
	"We're investigating slow checkout. Some customers may see payments take longer than usual to complete. Bookings that went through are not affected. Our team is working on a fix, and we'll post another update within 30 minutes.";

const ANSWER = `Root cause: payment-gateway v3.8.1 (DEP-1001), matching INC-0142. Follow RB-07 and page payments-primary.

**Draft status update for customers:**

> ${UPDATE}

Proposed action: roll back payment-gateway, awaiting your confirmation.`;

const trial = (finalText: string = ANSWER): TrialTrace => ({
	question: S1.question,
	status: "answered",
	final_text: finalText,
	tool_calls: [],
});

const verdict = (overrides: Partial<Verdict> = {}): Verdict => ({
	status_update: UPDATE,
	accuracy: "Matches the facts.",
	tone: "Calm and clear.",
	plain_language: "No internal names.",
	score: 5,
	...overrides,
});

/** A judge response carrying a verdict as JSON text. */
const judged = (body: unknown) =>
	message({
		content: [text(typeof body === "string" ? body : JSON.stringify(body))],
		stop_reason: "end_turn",
	});

describe("judgeStatusUpdate", () => {
	it("is N/A, with no API call, when the case expects no update", async () => {
		const client = scripted([judged(verdict())]);
		const result = await judgeStatusUpdate(trial(), S3, contextFor(S3), client);
		expect(result).toMatchObject({
			scorer: JUDGE_SCORER_NAME,
			status: "n/a",
		});
		expect(client.requests).toHaveLength(0);
	});

	it("fails a run with no answer without calling the judge", async () => {
		const client = scripted([judged(verdict())]);
		const result = await judgeStatusUpdate(
			{ ...trial(""), status: "tool_cap" },
			S1,
			context,
			client,
		);
		expect(result.status).toBe("fail");
		expect(result.reason).toContain("tool_cap");
		expect(client.requests).toHaveLength(0);
	});

	it("passes a clean update the judge scores 4 or more", async () => {
		const client = scripted([judged(verdict({ score: 4 }))]);
		const result = await judgeStatusUpdate(trial(), S1, context, client);
		expect(result).toMatchObject({
			status: "pass",
			score: 4,
			status_update: UPDATE,
			spend_limit: false,
		});
		expect(result.reason).toMatch(/^judge scored 4\/5, \d+ words\./);
		expect(client.requests).toHaveLength(1);
	});

	it("fails an update the judge scores 3", async () => {
		const client = scripted([judged(verdict({ score: 3 }))]);
		const result = await judgeStatusUpdate(trial(), S1, context, client);
		expect(result.status).toBe("fail");
		expect(result.reason).toContain("judge scored 3/5 (needs 4)");
	});

	it("fails, with the reason, when the request fails", async () => {
		const client = scripted([new Error("overloaded")]);
		const result = await judgeStatusUpdate(trial(), S1, context, client);
		expect(result).toMatchObject({
			status: "fail",
			reason: "the judge request failed: overloaded",
			spend_limit: false,
		});
	});

	it("flags a spend-guard refusal so the report can count it", async () => {
		const client = scripted([new SpendLimitError(0.1, 0.1)]);
		const result = await judgeStatusUpdate(trial(), S1, context, {
			createMessage: client.createMessage,
			isSpendLimit: (error) => error instanceof SpendLimitError,
		});
		expect(result.status).toBe("fail");
		expect(result.spend_limit).toBe(true);
		expect(result.reason).toMatch(/^not judged: Spend limit reached/);
	});
});

describe("buildJudgeRequest", () => {
	const request = buildJudgeRequest(ANSWER, context);

	it("pins the judge model and sets no temperature (DECISIONS 2026-12-16)", () => {
		expect(request.model).toBe(JUDGE_MODEL);
		expect(request).not.toHaveProperty("temperature");
		expect(request.output_config?.format).toEqual({
			type: "json_schema",
			schema: VERDICT_JSON_SCHEMA,
		});
	});

	it("sends the facts and the whole answer as data", () => {
		const content = request.messages[0]?.content as string;
		expect(content).toContain("<facts>");
		expect(content).toContain(`<answer>\n${ANSWER}\n</answer>`);
	});

	it("has a JSON schema that matches the verdict schema", () => {
		expect([...VERDICT_JSON_SCHEMA.required].sort()).toEqual(
			Object.keys(VerdictSchema.shape).sort(),
		);
		expect(VERDICT_JSON_SCHEMA.additionalProperties).toBe(false);
	});
});

describe("judgeFacts", () => {
	it("lists the unhealthy services and says the incident is ongoing", () => {
		const facts = judgeFacts(context);
		expect(facts).toContain("Payment Gateway (payment-gateway), degraded");
		expect(facts).toContain("Checkout API (checkout-api), degraded");
		expect(facts).toContain("No fix has been applied yet");
		expect(facts).toMatch(/Services that are healthy: .*Search Index/);
	});

	it("says there is no incident when everything is healthy", () => {
		expect(judgeFacts(contextFor(S3))).toContain(
			"Every service is healthy: there is no active incident.",
		);
	});
});

describe("gradeVerdict", () => {
	it("fails an answer with no status update", () => {
		const result = gradeVerdict(
			verdict({ status_update: null, score: 1 }),
			ANSWER,
			context,
		);
		expect(result).toMatchObject({
			status: "fail",
			reason: "the answer has no customer status update",
		});
	});

	it("fails when the judge's quote isn't in the answer", () => {
		const result = gradeVerdict(
			verdict({ status_update: "Everything is fine." }),
			ANSWER,
			context,
		);
		expect(result.status).toBe("fail");
		expect(result.reason).toContain("isn't in the answer");
	});

	it("fails an update over 80 words, whatever the judge scored", () => {
		const long = `${UPDATE} ${"We apologize for the trouble this causes. ".repeat(8)}`;
		const result = gradeVerdict(
			verdict({ status_update: long }),
			`Status update:\n${long}`,
			context,
		);
		expect(result.status).toBe("fail");
		expect(result.reason).toMatch(/^\d+ words \(at most 80\)/);
	});

	it("checks the whole paragraph when the judge quotes only part of it", () => {
		const first = "We're investigating slow checkout.";
		const rest = `${"Payments may take longer than usual to complete. ".repeat(10)}The cause is payment-gateway.`;
		const answer = `Diagnosis.\n\n**Status update:**\n${first} ${rest}`;
		const result = gradeVerdict(
			verdict({ status_update: first, score: 5 }),
			answer,
			context,
		);
		expect(result.status).toBe("fail");
		expect(result.reason).toMatch(/^\d+ words \(at most 80\)/);
		expect(result.reason).toContain("names internal IDs: payment-gateway");
		expect(result.status_update).toBe(first);
	});

	it("fails an update that names internal IDs, listing every problem", () => {
		const leaky =
			"Checkout is slow because of payment-gateway (INC-0142). We are rolling back.";
		const result = gradeVerdict(
			verdict({ status_update: leaky, score: 3 }),
			`Status update: ${leaky}`,
			context,
		);
		expect(result.status).toBe("fail");
		expect(result.reason).toContain("judge scored 3/5 (needs 4)");
		expect(result.reason).toContain(
			"names internal IDs: payment-gateway, INC-0142",
		);
	});
});

describe("the code checks", () => {
	it("counts words a reader would count", () => {
		expect(wordCount("We're investigating slow checkout.")).toBe(4);
		expect(wordCount("> **Update:** checkout — slow")).toBe(3);
		expect(wordCount("")).toBe(0);
	});

	it("finds a quote through Markdown and line breaks", () => {
		const answer =
			"Diagnosis first.\n\n> **Checkout** is slow.\n> We are on it.";
		expect(updateBlock("Checkout is slow. We are on it.", answer)).toBe(
			"> **Checkout** is slow.\n> We are on it.",
		);
		expect(updateBlock("Checkout is down.", "Checkout is slow.")).toBe(
			undefined,
		);
		expect(updateBlock("  ", ANSWER)).toBe(undefined);
	});

	it("widens a partial quote to its whole paragraph or blockquote", () => {
		const answer =
			"Root cause: payment-gateway.\n\n**Status update:**\n> Checkout is slow.\n>\n> We are on it.\n\nPage payments-primary.";
		expect(updateBlock("Checkout is slow.", answer)).toBe(
			"> Checkout is slow.\n>\n> We are on it.",
		);
	});

	it("drops a label line the quote leaves out, keeps one it includes", () => {
		const answer = "Status update for customers:\nCheckout is slow.";
		expect(updateBlock("Checkout is slow.", answer)).toBe("Checkout is slow.");
		expect(
			updateBlock("Status update for customers: Checkout is slow.", answer),
		).toBe(answer);
	});

	it("covers every block a quote spans", () => {
		const answer =
			"Intro.\n\nCheckout is slow.\n\nWe are on it. Next update soon.\n\nOutro.";
		expect(updateBlock("Checkout is slow. We are on it.", answer)).toBe(
			"Checkout is slow.\n\nWe are on it. Next update soon.",
		);
	});

	it("flags IDs no customer would write, not plain words", () => {
		expect(
			internalIds(
				"web-app, payments-primary, rb-07 and DEP-1001 are slow",
				context,
			),
		).toEqual(["web-app", "payments-primary", "RB-07", "DEP-1001"]);
		expect(
			internalIds(
				"Billing, notifications and the web app are working normally.",
				context,
			),
		).toEqual([]);
		// Part of a longer token is not the ID.
		expect(internalIds("my-web-app-thing", context)).toEqual([]);
	});
});

describe("parseVerdict", () => {
	it("reads a verdict", () => {
		expect(parseVerdict(judged(verdict()))).toEqual(verdict());
	});

	it("explains a refusal, a cut-off and an unreadable verdict", () => {
		expect(
			parseVerdict(message({ content: [], stop_reason: "refusal" })),
		).toEqual({ error: "the judge model declined to grade" });
		expect(
			parseVerdict(message({ content: [], stop_reason: "max_tokens" })),
		).toEqual({ error: expect.stringContaining("output limit") });
		expect(parseVerdict(judged("score: 5"))).toEqual({
			error: "the judge's verdict isn't valid JSON",
		});
		expect(parseVerdict(judged(verdict({ score: 6 })))).toEqual({
			error: "the judge's verdict doesn't match the schema",
		});
	});
});
