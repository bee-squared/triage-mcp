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
	/** Injectable clock, in milliseconds, for tests. */
	readonly now?: () => number;
	/**
	 * Callers tracked at once. Past this, expired windows are dropped first,
	 * then the oldest, so a flood of addresses can't grow memory without bound.
	 */
	readonly maxClients?: number;
}

export interface RateLimiter {
	/** Counts one request for `key` and says whether it may proceed. */
	take(key: string): RateLimitDecision;
	/** Callers currently tracked (for tests). */
	readonly size: number;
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
	const windows = new Map<string, { count: number; resetAt: number }>();

	const makeRoom = (time: number): void => {
		for (const [key, window] of windows) {
			if (window.resetAt <= time) windows.delete(key);
		}
		// Still full: every window is live, so drop the oldest (Maps keep
		// insertion order).
		while (windows.size >= maxClients) {
			const oldest = windows.keys().next().value;
			if (oldest === undefined) break;
			windows.delete(oldest);
		}
	};

	return {
		take(key) {
			const time = now();
			let window = windows.get(key);
			if (window === undefined || window.resetAt <= time) {
				if (window !== undefined) windows.delete(key);
				if (windows.size >= maxClients) makeRoom(time);
				window = { count: 0, resetAt: time + windowMs };
				windows.set(key, window);
			}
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
		const decision = limiter.take(clientIp(c) ?? UNKNOWN_CLIENT);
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
