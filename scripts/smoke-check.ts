import { parseArgs } from "node:util";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

// Post-deploy smoke check for the hosted endpoint (`pnpm smoke <url>`). It
// checks `/health`, talks MCP to `/mcp` as a 2026-07-28 client and as a
// 2025-era one, then sends tool calls at a steady rate and measures them
// against the PRD's hosting NFRs:
//
//   first request (cold start, if the deployment was idle)   under 2 s
//   tool call round trip, warm                               p95 under 500 ms
//   sustained load                                           10 req/s, no errors
//
// The endpoint allows 60 requests a minute per IP, so the default load phase
// (40 calls) plus the other checks fit one minute's budget. A longer load
// phase needs a deployment with a higher RATE_LIMIT_PER_MINUTE.

/** The MCP revision the server must report and negotiate. */
const SPEC_REVISION = "2026-07-28";
const EXPECTED_TOOLS = 8;

/** Requests the checks before the load phase send, at most. */
export const SETUP_REQUESTS = 8;

export interface SmokeThresholds {
	readonly firstRequestMs: number;
	readonly warmP95Ms: number;
}

/** PRD NFRs for the hosted endpoint. */
export const DEFAULT_THRESHOLDS: SmokeThresholds = {
	firstRequestMs: 2000,
	warmP95Ms: 500,
};

export interface SmokeOptions {
	/** The deployment's base URL, e.g. https://triage-mcp.vercel.app. */
	readonly baseUrl: URL;
	/** Tool calls per second in the load phase. */
	readonly rps?: number;
	/** Length of the load phase. 0 skips it. */
	readonly seconds?: number;
	readonly thresholds?: SmokeThresholds;
	/** Added to every request, e.g. a Vercel protection bypass. */
	readonly headers?: Readonly<Record<string, string>>;
	/** Injectable for tests. */
	readonly fetch?: typeof fetch;
	readonly now?: () => number;
	readonly sleep?: (ms: number) => Promise<void>;
}

export interface SmokeCheck {
	readonly name: string;
	readonly ok: boolean;
	readonly detail: string;
}

export interface SmokeReport {
	readonly ok: boolean;
	readonly checks: readonly SmokeCheck[];
	/** HTTP requests sent, all checks included. */
	readonly requests: number;
}

/** The value at the given percentile (0 to 100), nearest-rank method. */
export function percentile(values: readonly number[], p: number): number {
	if (values.length === 0) return Number.NaN;
	const sorted = [...values].sort((a, b) => a - b);
	const rank = Math.ceil((p / 100) * sorted.length);
	return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? Number.NaN;
}

const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/** An actionable reading of an HTTP status the endpoint answered with. */
function statusHint(status: number): string {
	switch (status) {
		case 401:
			return " The deployment is protected: set VERCEL_AUTOMATION_BYPASS_SECRET, or test the production URL.";
		case 403:
			return " The Host or Origin isn't allowed: add the hostname to ALLOWED_HOSTS in the project's environment variables, then redeploy.";
		case 429:
			return " Rate limited: wait a minute, shorten --seconds, or raise RATE_LIMIT_PER_MINUTE on this deployment.";
		default:
			return "";
	}
}

export async function runSmoke(options: SmokeOptions): Promise<SmokeReport> {
	const {
		baseUrl,
		rps = 10,
		seconds = 4,
		thresholds = DEFAULT_THRESHOLDS,
		headers = {},
		now = () => performance.now(),
		sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
	} = options;
	const baseFetch = options.fetch ?? fetch;
	const checks: SmokeCheck[] = [];
	const check = (name: string, ok: boolean, detail: string): boolean => {
		checks.push({ name, ok, detail });
		return ok;
	};
	const report = (): SmokeReport => ({
		ok: checks.every((c) => c.ok),
		checks,
		requests,
	});

	// Every request goes through here, so the report can count them and
	// name the first refusal the endpoint answered with.
	let requests = 0;
	const statuses: number[] = [];
	const countingFetch = async (
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		const request = new Request(input, init);
		for (const [name, value] of Object.entries(headers)) {
			request.headers.set(name, value);
		}
		requests += 1;
		const response = await baseFetch(request);
		statuses.push(response.status);
		return response;
	};
	const refusal = (): string => {
		const status = statuses.find((s) => s >= 400);
		return status === undefined
			? ""
			: ` (HTTP ${status}).${statusHint(status)}`;
	};
	const url = (path: string): URL => new URL(path, baseUrl);

	// 1. /health, timed: the first request is the cold start if nothing has
	// called the deployment for a while.
	let scenario: unknown;
	let remaining: number | undefined;
	{
		const start = now();
		let response: Response;
		try {
			response = await countingFetch(url("/health"));
		} catch (error) {
			check("health", false, `GET /health failed: ${message(error)}`);
			return report();
		}
		const ms = Math.round(now() - start);
		if (response.status !== 200) {
			check(
				"health",
				false,
				`GET /health answered ${response.status}.${statusHint(response.status)}`,
			);
			return report();
		}
		const parsed: unknown = await response.json().catch(() => undefined);
		// `null`, arrays and other non-objects count as an unexpected body.
		const body: Record<string, unknown> =
			typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		const healthy =
			body.status === "ok" && body.spec_revision === SPEC_REVISION;
		scenario = body.scenario;
		check(
			"health",
			healthy,
			healthy
				? `v${String(body.version)}, spec ${SPEC_REVISION}, scenario ${String(scenario)}`
				: `unexpected body: ${String(JSON.stringify(parsed)).slice(0, 200)}`,
		);
		check(
			"first request",
			ms < thresholds.firstRequestMs,
			`${ms} ms (limit ${thresholds.firstRequestMs} ms; a cold start only if the deployment was idle)`,
		);
		const header = response.headers.get("ratelimit-remaining");
		if (header !== null && /^\d+$/.test(header)) remaining = Number(header);
	}

	// Stop before the load phase would run into the rate limit and report
	// 429s as server errors.
	const loadCalls = Math.max(0, Math.round(rps * seconds));
	// `remaining` was read after /health, which SETUP_REQUESTS counts.
	const needed = SETUP_REQUESTS - 1 + loadCalls;
	if (remaining !== undefined && remaining < needed) {
		check(
			"rate-limit budget",
			false,
			`${remaining} requests left this minute, ${needed} more needed.${statusHint(429)}`,
		);
		return report();
	}

	// 2. MCP as a 2026-07-28 client: list the tools and call one.
	const transport = new StreamableHTTPClientTransport(url("/mcp"), {
		fetch: countingFetch,
	});
	const client = new Client(
		{ name: "triage-mcp-smoke", version: "1.0.0" },
		{ versionNegotiation: { mode: { pin: SPEC_REVISION } } },
	);
	try {
		await client.connect(transport);
		const { tools } = await client.listTools();
		check(
			"tools",
			tools.length === EXPECTED_TOOLS,
			`${tools.length} tools listed (expected ${EXPECTED_TOOLS})`,
		);
		const result = await client.callTool({
			name: "get_service_health",
			arguments: {},
		});
		const served = (result.structuredContent as { scenario_id?: unknown })
			?.scenario_id;
		check(
			"tool call",
			result.isError !== true && served === scenario,
			`get_service_health answered for scenario ${String(served)}`,
		);
	} catch (error) {
		check("tools", false, `MCP request failed: ${message(error)}${refusal()}`);
		await client.close().catch(() => undefined);
		return report();
	}

	// 3. MCP as a 2025-era client, through the server's stateless fallback
	// (FR-23). claude.ai's connector may still speak this era.
	const legacy = new Client(
		{ name: "triage-mcp-smoke", version: "1.0.0" },
		{ versionNegotiation: { mode: "legacy" } },
	);
	try {
		await legacy.connect(
			new StreamableHTTPClientTransport(url("/mcp"), { fetch: countingFetch }),
		);
		const result = await legacy.callTool({
			name: "get_service_health",
			arguments: {},
		});
		check(
			"legacy client",
			result.isError !== true,
			"2025-era client called get_service_health",
		);
	} catch (error) {
		check(
			"legacy client",
			false,
			`2025-era request failed: ${message(error)}${refusal()}`,
		);
	} finally {
		await legacy.close().catch(() => undefined);
	}

	// 4. Load: one tool call every 1000/rps ms, without waiting for earlier
	// ones, so slow responses overlap as they would under real traffic.
	if (loadCalls > 0) {
		const latencies: number[] = [];
		const failures: string[] = [];
		const calls: Promise<void>[] = [];
		const interval = 1000 / rps;
		const started = now();
		for (let i = 0; i < loadCalls; i += 1) {
			const due = started + i * interval;
			const wait = due - now();
			if (wait > 0) await sleep(wait);
			calls.push(
				(async () => {
					const start = now();
					try {
						const result = await client.callTool({
							name: "get_service_health",
							arguments: {},
						});
						if (result.isError === true) failures.push("tool error");
						else latencies.push(now() - start);
					} catch (error) {
						failures.push(message(error));
					}
				})(),
			);
		}
		await Promise.all(calls);
		const elapsed = (now() - started) / 1000;
		check(
			"load",
			failures.length === 0,
			failures.length === 0
				? `${loadCalls} calls at ${rps}/s over ${elapsed.toFixed(1)} s, no errors`
				: `${failures.length} of ${loadCalls} calls failed, first: ${failures[0]}${refusal()}`,
		);
		const p50 = Math.round(percentile(latencies, 50));
		const p95 = Math.round(percentile(latencies, 95));
		check(
			"warm p95",
			latencies.length > 0 && p95 < thresholds.warmP95Ms,
			`p95 ${p95} ms, p50 ${p50} ms (limit ${thresholds.warmP95Ms} ms)`,
		);
	}
	await client.close().catch(() => undefined);
	return report();
}

/** The report as plain text lines, readable without color. */
export function formatReport(report: SmokeReport): string {
	const width = Math.max(...report.checks.map((c) => c.name.length), 0);
	const lines = report.checks.map(
		(c) => `${c.ok ? "PASS" : "FAIL"}  ${c.name.padEnd(width)}  ${c.detail}`,
	);
	lines.push(
		"",
		`${report.ok ? "Smoke test passed" : "Smoke test FAILED"} (${report.requests} requests).`,
	);
	return lines.join("\n");
}

export const USAGE = `Usage: pnpm smoke <base-url> [--rps N] [--seconds N]

Checks a deployed endpoint: /health, MCP over /mcp (2026-07-28 and
2025-era clients), then tool calls at a steady rate against the hosting
NFRs (first request under 2 s, warm p95 under 500 ms, no errors at 10/s).

Options:
  --rps N       tool calls per second in the load phase (default 10)
  --seconds N   length of the load phase, 0 to skip it (default 4)
  --help        show this help

The endpoint allows 60 requests a minute per IP. The default run sends
about ${SETUP_REQUESTS + 40}; a longer load phase needs a higher
RATE_LIMIT_PER_MINUTE on the deployment. Set
VERCEL_AUTOMATION_BYPASS_SECRET to test a protected preview deployment.

Example: pnpm smoke https://triage-mcp.vercel.app`;

export type SmokeArgs =
	| {
			readonly kind: "run";
			readonly baseUrl: URL;
			readonly rps: number;
			readonly seconds: number;
	  }
	| { readonly kind: "help" }
	| { readonly kind: "error"; readonly message: string };

/** Parses `pnpm smoke` arguments; never throws. */
export function parseSmokeArgs(argv: readonly string[]): SmokeArgs {
	const config = {
		args: [...argv],
		allowPositionals: true,
		options: {
			rps: { type: "string" },
			seconds: { type: "string" },
			help: { type: "boolean" },
		},
	} as const;
	let parsed: ReturnType<typeof parseArgs<typeof config>>;
	try {
		parsed = parseArgs(config);
	} catch (error) {
		return { kind: "error", message: message(error) };
	}
	const { values, positionals } = parsed;
	if (values.help) return { kind: "help" };
	if (positionals.length !== 1) {
		return { kind: "error", message: "Give exactly one base URL." };
	}
	const raw = positionals[0] ?? "";
	const baseUrl = URL.parse(raw);
	if (
		baseUrl === null ||
		(baseUrl.protocol !== "https:" && baseUrl.protocol !== "http:")
	) {
		return { kind: "error", message: `"${raw}" is not an http(s) URL.` };
	}
	const rps = Number(values.rps ?? 10);
	if (!Number.isFinite(rps) || rps <= 0) {
		return {
			kind: "error",
			message: `--rps must be a number above 0, got "${values.rps}".`,
		};
	}
	const seconds = Number(values.seconds ?? 4);
	if (!Number.isFinite(seconds) || seconds < 0) {
		return {
			kind: "error",
			message: `--seconds must be a number of 0 or more, got "${values.seconds}".`,
		};
	}
	return { kind: "run", baseUrl, rps, seconds };
}
