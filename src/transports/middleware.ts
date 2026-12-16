import type { Context, MiddlewareHandler } from "hono";

// Hono middleware for the HTTP transport: a per-IP rate limit (PRD NFR, 60
// requests a minute) and a request log that records metadata only. Host and
// Origin checks come from `@modelcontextprotocol/hono`, and the 64 KB body
// limit from the SDK handler, so this file holds only what the SDK lacks.

/** Returns the caller's IP, or undefined when it can't be told. */
export type ClientIp = (c: Context) => string | undefined;

/**
 * The first address in `X-Forwarded-For`, else `X-Real-IP`. Only trust this
 * behind a proxy that overwrites those headers, as Vercel does: anywhere else
 * a client can send any value and dodge the rate limit.
 */
export const forwardedClientIp: ClientIp = (c) => {
	const first = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
	if (first) return first;
	return c.req.header("x-real-ip")?.trim() || undefined;
};

/** Callers with no known IP share one bucket, so they can't bypass the limit. */
export const UNKNOWN_CLIENT = "unknown";

export interface RateLimitDecision {
	readonly allowed: boolean;
	readonly limit: number;
	readonly remaining: number;
	/** Whole seconds until the caller's window resets (at least 1). */
	readonly resetSeconds: number;
}

export interface RateLimiterOptions {
	/** Requests allowed per caller per window. */
	readonly limit: number;
	readonly windowMs?: number;
	/** Injectable clock, in milliseconds, for tests. Must not go backwards. */
	readonly now?: () => number;
	/**
	 * Callers tracked at once, so a flood of addresses can't grow memory
	 * without bound. When every tracked window is still live, new callers
	 * share one overflow window instead of evicting anyone.
	 */
	readonly maxClients?: number;
}

export interface RateLimiter {
	/** Counts one request for `key` and says whether it may proceed. */
	take(key: string): RateLimitDecision;
	/** Callers currently tracked, not counting the overflow window (for tests). */
	readonly size: number;
}

interface Window {
	count: number;
	resetAt: number;
}

/**
 * A fixed-window counter per caller, in memory. Each serverless instance
 * keeps its own, so the limit is per instance, not global (see DECISIONS.md).
 */
export function createRateLimiter({
	limit,
	windowMs = 60_000,
	now = Date.now,
	maxClients = 10_000,
}: RateLimiterOptions): RateLimiter {
	// A window is (re)inserted when it starts, and every window lasts
	// `windowMs`, so the Map's insertion order is also expiry order.
	const windows = new Map<string, Window>();
	// Shared by new callers while the table is full of live windows. Evicting
	// a live window instead would reset that caller's count, which an
	// attacker rotating addresses could use to clear their own.
	let overflow: Window = { count: 0, resetAt: 0 };

	const fresh = (time: number): Window => ({
		count: 0,
		resetAt: time + windowMs,
	});

	/** Drops expired windows from the front, stopping at the first live one. */
	const sweep = (time: number): void => {
		for (const [key, window] of windows) {
			if (window.resetAt > time) return;
			windows.delete(key);
		}
	};

	const windowFor = (key: string, time: number): Window => {
		const existing = windows.get(key);
		if (existing !== undefined && existing.resetAt > time) return existing;
		if (existing !== undefined) windows.delete(key);
		if (windows.size >= maxClients) sweep(time);
		if (windows.size >= maxClients) {
			if (overflow.resetAt <= time) overflow = fresh(time);
			return overflow;
		}
		const window = fresh(time);
		windows.set(key, window);
		return window;
	};

	return {
		take(key) {
			const time = now();
			const window = windowFor(key, time);
			window.count += 1;
			return {
				allowed: window.count <= limit,
				limit,
				remaining: Math.max(0, limit - window.count),
				resetSeconds: Math.max(1, Math.ceil((window.resetAt - time) / 1000)),
			};
		},
		get size() {
			return windows.size;
		},
	};
}

const IPV4_MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/**
 * The rate-limit key for an address. IPv4 addresses count one by one. IPv6
 * addresses count by their /64 prefix, since one host usually holds a whole
 * /64 and could otherwise rotate through addresses to dodge the limit.
 */
export function rateLimitKey(ip: string | undefined): string {
	if (ip === undefined || ip === "") return UNKNOWN_CLIENT;
	const address = ip.toLowerCase().split("%")[0] ?? "";
	if (!address.includes(":")) return address;
	const mapped = IPV4_MAPPED.exec(address);
	if (mapped?.[1]) return mapped[1];
	const halves = address.split("::");
	if (halves.length > 2) return address;
	const head = halves[0] ? halves[0].split(":") : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const missing = 8 - head.length - tail.length;
	if (missing < 0 || (halves.length === 1 && missing !== 0)) return address;
	const groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
	if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return address;
	const prefix = groups
		.slice(0, 4)
		.map((group) => Number.parseInt(group, 16).toString(16));
	return `${prefix.join(":")}::/64`;
}

/**
 * Answers 429 with `Retry-After` once a caller passes the limit. Every
 * response carries `RateLimit-Limit`, `RateLimit-Remaining` and
 * `RateLimit-Reset`, so well-behaved clients can slow down first.
 */
export function rateLimit(
	limiter: RateLimiter,
	clientIp: ClientIp,
): MiddlewareHandler {
	return async (c, next) => {
		// Browser preflights are answered by the CORS middleware before this
		// one, so they don't use up the caller's budget.
		const decision = limiter.take(rateLimitKey(clientIp(c)));
		const headers = {
			"RateLimit-Limit": String(decision.limit),
			"RateLimit-Remaining": String(decision.remaining),
			"RateLimit-Reset": String(decision.resetSeconds),
		};
		if (!decision.allowed) {
			return c.json(
				{
					jsonrpc: "2.0",
					error: {
						code: -32000,
						message: `Rate limit exceeded: ${decision.limit} requests per minute. Retry in ${decision.resetSeconds} s.`,
					},
					id: null,
				},
				429,
				{ ...headers, "Retry-After": String(decision.resetSeconds) },
			);
		}
		await next();
		for (const [name, value] of Object.entries(headers)) {
			c.res.headers.set(name, value);
		}
	};
}

const MAX_LOGGED_PATH = 100;

/** One line per request. Never the body, headers, query string or IP. */
export interface RequestLogEntry {
	readonly time: string;
	readonly method: string;
	readonly path: string;
	readonly status: number;
	readonly ms: number;
}

/**
 * Logs each request's metadata as one JSON line once the response is ready.
 * For an SSE response that is when the stream opens, not when it ends.
 */
export function requestLog(
	write: (line: string) => void,
	now: () => number = performance.now.bind(performance),
): MiddlewareHandler {
	return async (c, next) => {
		const start = now();
		await next();
		const entry: RequestLogEntry = {
			time: new Date().toISOString(),
			method: c.req.method,
			// The path is caller-chosen (`/mcp/<anything>`), so cap it.
			path: c.req.path.slice(0, MAX_LOGGED_PATH),
			status: c.res.status,
			ms: Math.round(now() - start),
		};
		write(JSON.stringify(entry));
	};
}
