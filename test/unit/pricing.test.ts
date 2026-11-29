import { describe, expect, it } from "vitest";
import {
	AGENT_MODELS,
	addUsage,
	costUsd,
	isAgentModel,
	LONG_PROMPT_PRICES,
	PRICES,
	ZERO_USAGE,
} from "../../src/agent/pricing.js";

describe("pricing", () => {
	it("prices every model the agent accepts", () => {
		for (const model of AGENT_MODELS) expect(PRICES[model]).toBeDefined();
	});

	it("bills each kind of token at its own rate", () => {
		const usage = {
			input_tokens: 1_000_000,
			output_tokens: 1_000_000,
			cache_creation_input_tokens: 1_000_000,
			cache_read_input_tokens: 1_000_000,
		};
		expect(costUsd("claude-sonnet-5-5", usage)).toBeCloseTo(2 + 10 + 2.5 + 0.1);
		// A 3M-token prompt is on Haiku's long-prompt card.
		expect(costUsd("claude-haiku-5-5", usage)).toBeCloseTo(
			0.5 + 2.5 + 0.625 + 0.05,
		);
	});

	it("picks Haiku's rate card by the request's whole prompt", () => {
		const at = (input: number, write: number, read: number) =>
			costUsd("claude-haiku-5-5", {
				input_tokens: input,
				output_tokens: 1000,
				cache_creation_input_tokens: write,
				cache_read_input_tokens: read,
			});
		// 100K exactly stays on the short card: $0.10 in, $0.50 out.
		expect(at(100_000, 0, 0)).toBeCloseTo(0.01 + 0.0005, 8);
		// Cache writes and reads count toward the threshold.
		expect(at(40_000, 40_000, 20_001)).toBeCloseTo(
			(40_000 * 0.5 + 1000 * 2.5 + 40_000 * 0.625 + 20_001 * 0.05) / 1e6,
			8,
		);
	});

	it("charges 1.25x input for a 5-minute cache write on every card", () => {
		const cards = [
			...Object.values(PRICES),
			...Object.values(LONG_PROMPT_PRICES).map((l) => l.price),
		];
		for (const price of cards) {
			expect(price.cacheWrite).toBeCloseTo(price.input * 1.25);
		}
	});

	it("returns null for a model it doesn't know", () => {
		expect(costUsd("claude-unknown", ZERO_USAGE)).toBeNull();
	});

	it("adds usage field by field", () => {
		const one = {
			input_tokens: 1,
			output_tokens: 2,
			cache_creation_input_tokens: 3,
			cache_read_input_tokens: 4,
		};
		expect(addUsage(one, one)).toEqual({
			input_tokens: 2,
			output_tokens: 4,
			cache_creation_input_tokens: 6,
			cache_read_input_tokens: 8,
		});
	});

	it("accepts only the listed agent models", () => {
		expect(isAgentModel("claude-sonnet-5-5")).toBe(true);
		expect(isAgentModel("claude-sonnet-5")).toBe(false);
	});
});
