import { describe, expect, it } from "vitest";
import {
	createRateLimiter,
	rateLimitKey,
	UNKNOWN_CLIENT,
} from "../../src/transports/middleware.js";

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

	it("drops expired windows to make room, keeping live ones", () => {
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
		expect(limiter.take("c").allowed).toBe(true);
		expect(limiter.size).toBe(2);
		// b is still limited: only the expired window was dropped.
		expect(limiter.take("b").allowed).toBe(false);
	});

	it("puts new callers in a shared overflow window when every window is live, evicting no one", () => {
		let time = 0;
		const limiter = createRateLimiter({
			limit: 1,
			windowMs: 1_000,
			now: () => time,
			maxClients: 2,
		});
		limiter.take("a");
		limiter.take("b");
		// Rotating to new addresses can't reset a or b.
		expect(limiter.take("c").allowed).toBe(true);
		expect(limiter.take("d").allowed).toBe(false);
		expect(limiter.size).toBe(2);
		expect(limiter.take("a").allowed).toBe(false);
		expect(limiter.take("b").allowed).toBe(false);

		// Once the windows expire, new callers get their own again.
		time = 1_000;
		expect(limiter.take("d").allowed).toBe(true);
		expect(limiter.take("c").allowed).toBe(true);
		expect(limiter.take("c").allowed).toBe(false);
	});
});

describe("rateLimitKey", () => {
	it("keys IPv4 by address and unknown callers together", () => {
		expect(rateLimitKey("203.0.113.7")).toBe("203.0.113.7");
		expect(rateLimitKey(undefined)).toBe(UNKNOWN_CLIENT);
		expect(rateLimitKey("")).toBe(UNKNOWN_CLIENT);
	});

	it("keys IPv6 by /64 prefix, whatever the spelling", () => {
		const key = "2001:db8:1:2::/64";
		expect(rateLimitKey("2001:db8:1:2::1")).toBe(key);
		expect(rateLimitKey("2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd")).toBe(key);
		expect(rateLimitKey("2001:db8:1:2::1%eth0")).toBe(key);
		expect(rateLimitKey("::1")).toBe("0:0:0:0::/64");
		expect(rateLimitKey("2001:db8::")).toBe("2001:db8:0:0::/64");
	});

	it("unwraps IPv4-mapped IPv6 addresses", () => {
		expect(rateLimitKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
	});

	it("keeps a malformed address as it is", () => {
		expect(rateLimitKey("1::2::3")).toBe("1::2::3");
		expect(rateLimitKey("zz::1")).toBe("zz::1");
	});
});
