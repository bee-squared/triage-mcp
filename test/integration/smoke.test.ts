import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import type { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import {
	formatReport,
	parseSmokeArgs,
	percentile,
	runSmoke,
	SETUP_REQUESTS,
	type SmokeOptions,
} from "../../scripts/smoke-check.js";
import { createHttpApp, type HttpApp } from "../../src/transports/http-app.js";
import { forwardedClientIp } from "../../src/transports/middleware.js";

// Runs the smoke check against the real app in process: its fetch goes to
// `app.request`, and the load phase doesn't wait between calls.

const HOST = "triage-mcp.vercel.app";
const BASE = new URL(`https://${HOST}`);

let current: HttpApp | undefined;

afterEach(async () => {
	await current?.close();
	current = undefined;
});

function makeApp(
	overrides: { rateLimitPerMinute?: number; allowedHosts?: string[] } = {},
): Hono {
	current = createHttpApp({
		defaultScenario: "checkout-latency",
		allowedHosts: overrides.allowedHosts ?? [HOST],
		allowedOrigins: [HOST],
		rateLimitPerMinute: overrides.rateLimitPerMinute ?? 60,
		clientIp: forwardedClientIp,
		log: () => {},
	});
	return current.app;
}

function smoke(app: Hono, options: Partial<SmokeOptions> = {}) {
	return runSmoke({
		baseUrl: BASE,
		fetch: async (input, init) => {
			const request = new Request(input, init);
			request.headers.set("host", new URL(request.url).host);
			request.headers.set("x-forwarded-for", "198.51.100.1");
			return app.request(request);
		},
		sleep: async () => {},
		...options,
	});
}

describe("runSmoke", () => {
	it("passes against the app, within one minute's rate-limit budget", async () => {
		const report = await smoke(makeApp());
		expect(report.checks.map((c) => [c.name, c.ok])).toEqual([
			["health", true],
			["first request", true],
			["tools", true],
			["tool call", true],
			["legacy client", true],
			["load", true],
			["warm p95", true],
		]);
		expect(report.ok).toBe(true);
		// The default run must fit the 60/min limit with room to spare, and
		// SETUP_REQUESTS must cover everything outside the load phase.
		expect(report.requests).toBeLessThanOrEqual(SETUP_REQUESTS + 40);
		expect(report.requests).toBeLessThan(60);
		expect(formatReport(report)).toMatch(/Smoke test passed \(\d+ requests\)/);
	});

	it("adds the given headers to every request", async () => {
		const app = makeApp();
		const seen: (string | null)[] = [];
		const report = await runSmoke({
			baseUrl: BASE,
			seconds: 0,
			headers: { "x-vercel-protection-bypass": "s3cret" },
			fetch: async (input, init) => {
				const request = new Request(input, init);
				seen.push(request.headers.get("x-vercel-protection-bypass"));
				request.headers.set("host", HOST);
				return app.request(request);
			},
		});
		expect(report.ok).toBe(true);
		expect(seen.length).toBe(report.requests);
		expect(new Set(seen)).toEqual(new Set(["s3cret"]));
	});

	it("explains a 403 from the Host allowlist", async () => {
		const report = await smoke(
			makeApp({ allowedHosts: ["elsewhere.example"] }),
		);
		expect(report.ok).toBe(false);
		expect(report.checks).toHaveLength(1);
		expect(report.checks[0]?.detail).toMatch(/403.*ALLOWED_HOSTS/);
	});

	it("stops before the load phase when the rate limit can't fit it", async () => {
		const report = await smoke(makeApp({ rateLimitPerMinute: 20 }));
		expect(report.ok).toBe(false);
		expect(report.checks.at(-1)).toMatchObject({
			name: "rate-limit budget",
			ok: false,
		});
		expect(report.checks.at(-1)?.detail).toMatch(/RATE_LIMIT_PER_MINUTE/);
		expect(report.requests).toBe(1);
	});

	it("fails a check over its latency threshold", async () => {
		const report = await smoke(makeApp(), {
			seconds: 1,
			thresholds: { firstRequestMs: 0, warmP95Ms: 0 },
		});
		expect(report.ok).toBe(false);
		const failed = report.checks.filter((c) => !c.ok).map((c) => c.name);
		expect(failed).toEqual(["first request", "warm p95"]);
	});

	it("fails health, without throwing, on a body that isn't a JSON object", async () => {
		for (const text of ["null", "[]", "42", "not json"]) {
			const report = await runSmoke({
				baseUrl: BASE,
				fetch: async () => new Response(text, { status: 200 }),
			});
			expect(report.ok).toBe(false);
			expect(report.checks[0]).toMatchObject({ name: "health", ok: false });
			expect(report.checks[0]?.detail).toMatch(/^unexpected body/);
		}
	});

	it("reports a server that can't be reached", async () => {
		const report = await runSmoke({
			baseUrl: BASE,
			fetch: async () => {
				throw new TypeError("fetch failed");
			},
		});
		expect(report.ok).toBe(false);
		expect(report.checks[0]?.detail).toMatch(
			/GET \/health failed: fetch failed/,
		);
	});
});

describe("percentile", () => {
	it("uses the nearest rank", () => {
		const values = Array.from({ length: 20 }, (_, i) => i + 1);
		expect(percentile(values, 50)).toBe(10);
		expect(percentile(values, 95)).toBe(19);
		expect(percentile([7], 95)).toBe(7);
		expect(percentile([], 95)).toBeNaN();
	});
});

describe("parseSmokeArgs", () => {
	it("reads the URL and options, with defaults", () => {
		expect(parseSmokeArgs(["https://x.vercel.app"])).toMatchObject({
			kind: "run",
			rps: 10,
			seconds: 4,
		});
		expect(
			parseSmokeArgs(["http://localhost:3000", "--rps", "2", "--seconds", "0"]),
		).toMatchObject({ kind: "run", rps: 2, seconds: 0 });
		expect(parseSmokeArgs(["--help"])).toEqual({ kind: "help" });
	});

	it("rejects bad input with a message", () => {
		for (const argv of [
			[],
			["a", "b"],
			["ftp://x"],
			["not a url"],
			["https://x", "--rps", "0"],
			["https://x", "--seconds", "-1"],
			["https://x", "--bogus"],
		]) {
			expect(parseSmokeArgs(argv)).toMatchObject({ kind: "error" });
		}
	});
});

describe("pnpm smoke entry point", { timeout: 20_000 }, () => {
	it("exits 2 with usage on bad arguments, and writes nothing to stdout", () => {
		const result = spawnSync(
			resolve("node_modules/.bin/tsx"),
			[resolve("scripts/smoke.ts"), "not-a-url"],
			{ encoding: "utf8" },
		);
		expect(result.status).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr).toMatch(/is not an http\(s\) URL[\s\S]*Usage:/);
	});
});
