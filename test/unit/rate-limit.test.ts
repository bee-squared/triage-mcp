import { describe, expect, it } from "vitest";
import { createRateLimiter } from "../../src/transports/middleware.js";

describe("createRateLimiter", () => {
	it("allows `limit` requests per window, then refuses until it resets", () => {
		let time = 1_000;
		const limiter = createRateLimiter({ limit: 2, now: () => time });
		expect(limiter.take("a")).toEqual({
			allowed: true,
			limit: 2,
			remaining: 1,
			resetSeconds: 60,
		});
		expect(limiter.take("a").allowed).toBe(true);
		time += 59_500;
		expect(limiter.take("a")).toEqual({
			allowed: false,
			limit: 2,
			remaining: 0,
			resetSeconds: 1,
		});
		time += 500;
		expect(limiter.take("a")).toMatchObject({ allowed: true, remaining: 1 });
	});

	it("drops expired windows first, then the oldest, past maxClients", () => {
		let time = 0;
		const limiter = createRateLimiter({
			limit: 1,
			windowMs: 1_000,
			now: () => time,
			maxClients: 2,
		});
		limiter.take("a");
		time = 500;
		limiter.take("b");
		time = 1_200; // a's window has expired, b's hasn't
		limiter.take("c");
		expect(limiter.size).toBe(2);
		// b is still limited: only the expired window was dropped.
		expect(limiter.take("b").allowed).toBe(false);

		// All live: the oldest (b) makes room for d.
		limiter.take("d");
		expect(limiter.size).toBe(2);
		expect(limiter.take("b").allowed).toBe(true);
	});
});
