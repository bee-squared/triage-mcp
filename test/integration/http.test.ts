import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import {
	createHttpApp,
	type HttpApp,
	type HttpAppOptions,
	MAX_BODY_BYTES,
	SPEC_REVISION,
} from "../../src/transports/http-app.js";
import {
	createRateLimiter,
	forwardedClientIp,
} from "../../src/transports/middleware.js";

// Drives the Hono app in process through `app.request`, so no port is
// opened, except the last block, which starts the real entry point.

const HOST = "triage.example.com";

let current: HttpApp | undefined;
let logs: string[] = [];

afterEach(async () => {
	await current?.close();
	current = undefined;
	logs = [];
});

function makeApp(overrides: Partial<HttpAppOptions> = {}): Hono {
	current = createHttpApp({
		defaultScenario: "checkout-latency",
		allowedHosts: [HOST, "localhost"],
		allowedOrigins: [HOST],
		rateLimitPerMinute: 60,
		clientIp: forwardedClientIp,
		log: (line) => logs.push(line),
		...overrides,
	});
	return current.app;
}

/** A fetch that serves from the app, adding the Host header a real server would get. */
function fetchVia(app: Hono, headers: Record<string, string> = {}) {
	return async (input: string | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		if (!request.headers.has("host")) {
			request.headers.set("host", new URL(request.url).host);
		}
		for (const [name, value] of Object.entries(headers)) {
			request.headers.set(name, value);
		}
		return app.request(request);
	};
}

async function connectClient(
	app: Hono,
	path: string,
	options: ConstructorParameters<typeof Client>[1] = {},
): Promise<Client> {
	const transport = new StreamableHTTPClientTransport(
		new URL(`https://${HOST}${path}`),
		{ fetch: fetchVia(app) },
	);
	const client = new Client({ name: "http-test", version: "0.0.0" }, options);
	await client.connect(transport);
	return client;
}

const modern = {
	versionNegotiation: { mode: { pin: "2026-07-28" } },
} as const;

/** A raw JSON-RPC POST, for checks the SDK client would never send. */
function post(
	app: Hono,
	body: string,
	headers: Record<string, string> = {},
	path = "/mcp",
): Promise<Response> {
	return Promise.resolve(
		app.request(`https://${HOST}${path}`, {
			method: "POST",
			headers: {
				host: HOST,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				...headers,
			},
			body,
		}),
	);
}

const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

describe("GET /health (FR-26)", () => {
	it("reports version, spec revision and the default scenario", async () => {
		const app = makeApp({ defaultScenario: "false-alarm" });
		const response = await app.request(`https://${HOST}/health`, {
			headers: { host: HOST },
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			status: "ok",
			name: "triage-mcp",
			version: expect.stringMatching(/^\d+\.\d+\.\d+/),
			spec_revision: "2026-07-28",
			scenario: "false-alarm",
			scenarios: expect.arrayContaining(["checkout-latency", "blast-radius"]),
		});
	});
});

describe("/mcp over Streamable HTTP", () => {
	it("serves a 2026-07-28 client statelessly (FR-22)", async () => {
		const app = makeApp();
		const client = await connectClient(app, "/mcp", modern);
		try {
			// The revision /health reports is the one clients negotiate.
			expect(client.getNegotiatedProtocolVersion()).toBe(SPEC_REVISION);
			const tools = await client.listTools();
			expect(tools.tools).toHaveLength(8);
			const result = await client.callTool({
				name: "get_service_health",
				arguments: {},
			});
			expect(result.structuredContent).toMatchObject({
				scenario_id: "checkout-latency",
			});
		} finally {
			await client.close();
		}
	});

	it("serves a 2025-era client through the stateless fallback (FR-23)", async () => {
		const app = makeApp();
		const client = await connectClient(app, "/mcp", {
			versionNegotiation: { mode: "legacy" },
		});
		try {
			expect(client.getProtocolEra()).toBe("legacy");
			const result = await client.callTool({
				name: "get_service_health",
				arguments: {},
			});
			expect(result.structuredContent).toMatchObject({
				scenario_id: "checkout-latency",
			});
		} finally {
			await client.close();
		}
	});

	it("serves one scenario per path, /mcp being the default (OQ-5)", async () => {
		const app = makeApp();
		const client = await connectClient(app, "/mcp/auth-cert-expiry", modern);
		try {
			const result = await client.callTool({
				name: "get_service_health",
				arguments: {},
			});
			expect(result.structuredContent).toMatchObject({
				scenario_id: "auth-cert-expiry",
			});
		} finally {
			await client.close();
		}
	});

	it("keeps acknowledgements across requests to the same scenario only", async () => {
		const app = makeApp();
		const ack = {
			name: "acknowledge_incident",
			arguments: {
				service: "payment-gateway",
				severity: "SEV2",
				summary: "Gateway latency",
			},
		};
		const first = await connectClient(app, "/mcp", modern);
		const second = await connectClient(app, "/mcp", modern);
		const other = await connectClient(app, "/mcp/false-alarm", modern);
		try {
			expect((await first.callTool(ack)).structuredContent).toMatchObject({
				confirmation_id: "ACK-0001",
			});
			// A new server per request, but the scenario's store is shared.
			expect((await second.callTool(ack)).structuredContent).toMatchObject({
				confirmation_id: "ACK-0002",
			});
			expect((await other.callTool(ack)).structuredContent).toMatchObject({
				confirmation_id: "ACK-0001",
			});
		} finally {
			await Promise.all([first.close(), second.close(), other.close()]);
		}
	});

	it("answers an unknown scenario with 404 and the closest valid paths", async () => {
		const app = makeApp();
		const response = await post(app, ping, {}, "/mcp/auth-cert");
		expect(response.status).toBe(404);
		const body = (await response.json()) as { error: { message: string } };
		expect(body.error.message).toMatch(/Unknown scenario "auth-cert"/);
		expect(body.error.message).toMatch(/Did you mean \/mcp\/auth-cert-expiry/);
	});

	it("answers other paths with 404", async () => {
		const app = makeApp();
		const response = await app.request(`https://${HOST}/nope`, {
			headers: { host: HOST },
		});
		expect(response.status).toBe(404);
	});

	it("answers a 2025-era session GET with 405, since nothing is kept between requests", async () => {
		const app = makeApp();
		const response = await app.request(`https://${HOST}/mcp`, {
			headers: { host: HOST, accept: "text/event-stream" },
		});
		expect(response.status).toBe(405);
	});

	it("rejects a non-JSON content type with 415", async () => {
		const app = makeApp();
		const response = await post(app, ping, { "content-type": "text/plain" });
		expect(response.status).toBe(415);
	});
});

describe("body limit (64 KB NFR)", () => {
	it("refuses a body over 64 KB with 413 and accepts one under it", async () => {
		const app = makeApp();
		const padded = (bytes: number) =>
			JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "ping",
				params: { pad: "x".repeat(bytes) },
			});
		const tooBig = await post(app, padded(MAX_BODY_BYTES));
		expect(tooBig.status).toBe(413);
		const fine = await post(app, padded(MAX_BODY_BYTES - 1000));
		expect(fine.status).not.toBe(413);
	});
});

describe("Host and Origin allowlists (FR-25)", () => {
	it("rejects a Host not on the list, on every route", async () => {
		const app = makeApp();
		for (const path of ["/health", "/mcp"]) {
			const response = await app.request(`https://${HOST}${path}`, {
				method: path === "/mcp" ? "POST" : "GET",
				headers: {
					host: "evil.example.net",
					"content-type": "application/json",
				},
				...(path === "/mcp" ? { body: ping } : {}),
			});
			expect(response.status).toBe(403);
		}
	});

	it("accepts a listed Host on any port", async () => {
		const app = makeApp();
		const response = await app.request("http://localhost:8123/health", {
			headers: { host: "localhost:8123" },
		});
		expect(response.status).toBe(200);
	});

	it("rejects a foreign Origin and allows a listed one or none", async () => {
		const app = makeApp();
		const foreign = await post(app, ping, {
			origin: "https://evil.example.net",
		});
		expect(foreign.status).toBe(403);
		const listed = await post(app, ping, { origin: `https://${HOST}` });
		expect(listed.status).not.toBe(403);
		const none = await post(app, ping);
		expect(none.status).not.toBe(403);
	});

	it("serves a full session through a listed Origin", async () => {
		const app = makeApp();
		const transport = new StreamableHTTPClientTransport(
			new URL(`https://${HOST}/mcp`),
			{ fetch: fetchVia(app, { origin: `https://${HOST}` }) },
		);
		const client = new Client({ name: "browser", version: "0.0.0" }, modern);
		await client.connect(transport);
		try {
			expect((await client.listTools()).tools).toHaveLength(8);
		} finally {
			await client.close();
		}
	});
});

describe("CORS for browser clients on a listed origin", () => {
	const ORIGIN = `https://${HOST}`;
	const preflight = (app: Hono, origin: string, path = "/mcp") =>
		app.request(`https://${HOST}${path}`, {
			method: "OPTIONS",
			headers: {
				host: HOST,
				origin,
				"access-control-request-method": "POST",
				"access-control-request-headers":
					"content-type, mcp-protocol-version, mcp-method",
			},
		});

	it("answers a preflight from a listed origin on /mcp and /mcp/<scenario>", async () => {
		const app = makeApp();
		for (const path of ["/mcp", "/mcp/blast-radius"]) {
			const response = await preflight(app, ORIGIN, path);
			expect(response.status).toBe(204);
			expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
			expect(response.headers.get("access-control-allow-methods")).toMatch(
				/POST/,
			);
			expect(response.headers.get("access-control-allow-headers")).toBe(
				"content-type,mcp-protocol-version,mcp-method",
			);
		}
	});

	it("refuses a preflight from a foreign origin", async () => {
		const app = makeApp();
		const response = await preflight(app, "https://evil.example.net");
		expect(response.status).toBe(403);
		expect(response.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("adds CORS headers to MCP responses for a listed origin, and none without an Origin", async () => {
		const app = makeApp();
		const browser = await post(app, ping, { origin: ORIGIN });
		expect(browser.headers.get("access-control-allow-origin")).toBe(ORIGIN);
		expect(browser.headers.get("access-control-expose-headers")).toMatch(
			/MCP-Protocol-Version/,
		);
		const connector = await post(app, ping);
		expect(connector.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("doesn't count preflights toward the rate limit, and a 429 stays readable", async () => {
		const app = makeApp({ rateLimitPerMinute: 1 });
		const ip = { "x-forwarded-for": "203.0.113.7" };
		const call = () => post(app, ping, { origin: ORIGIN, ...ip });
		expect((await preflight(app, ORIGIN)).status).toBe(204);
		expect((await call()).status).not.toBe(429);
		const limited = await call();
		expect(limited.status).toBe(429);
		expect(limited.headers.get("access-control-allow-origin")).toBe(ORIGIN);
	});
});

describe("rate limit (60/min/IP NFR)", () => {
	it("answers 429 with Retry-After past the limit, per IP, until the window resets", async () => {
		let time = 0;
		const app = makeApp({
			rateLimitPerMinute: 3,
			rateLimiter: createRateLimiter({ limit: 3, now: () => time }),
		});
		const health = (ip: string) =>
			app.request(`https://${HOST}/health`, {
				headers: { host: HOST, "x-forwarded-for": `${ip}, 10.0.0.1` },
			});
		const statuses = [];
		for (let i = 0; i < 4; i++)
			statuses.push((await health("203.0.113.7")).status);
		expect(statuses).toEqual([200, 200, 200, 429]);

		time = 15_000;
		const limited = await health("203.0.113.7");
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBe("45");
		expect(limited.headers.get("ratelimit-remaining")).toBe("0");
		expect(
			((await limited.json()) as { error: { message: string } }).error.message,
		).toMatch(/Rate limit exceeded: 3 requests per minute\. Retry in 45 s\./);

		// Another caller has its own budget.
		const other = await health("198.51.100.2");
		expect(other.status).toBe(200);
		expect(other.headers.get("ratelimit-remaining")).toBe("2");

		time = 60_000;
		expect((await health("203.0.113.7")).status).toBe(200);
	});

	it("counts IPv6 callers by /64 prefix", async () => {
		const app = makeApp({ rateLimitPerMinute: 1 });
		const health = (ip: string) =>
			app.request(`https://${HOST}/health`, {
				headers: { host: HOST, "x-forwarded-for": ip },
			});
		expect((await health("2001:db8:1:2::1")).status).toBe(200);
		expect((await health("2001:db8:1:2:ffff::9")).status).toBe(429);
		expect((await health("2001:db8:1:3::1")).status).toBe(200);
	});

	it("puts callers with no known IP in one shared bucket", async () => {
		const app = makeApp({ rateLimitPerMinute: 1 });
		const health = () =>
			app.request(`https://${HOST}/health`, { headers: { host: HOST } });
		expect((await health()).status).toBe(200);
		expect((await health()).status).toBe(429);
	});
});

describe("request log", () => {
	it("writes one JSON line of metadata per request, never the body or IP", async () => {
		const app = makeApp();
		await post(app, JSON.stringify({ secret: "hunter2" }), {
			"x-forwarded-for": "203.0.113.7",
		});
		await app.request(`https://${HOST}/health?token=abc`, {
			headers: { host: HOST },
		});
		const entries = logs.map(
			(line) => JSON.parse(line) as Record<string, unknown>,
		);
		const requests = entries.filter((entry) => "status" in entry);
		expect(requests).toHaveLength(2);
		expect(requests[1]).toEqual({
			time: expect.any(String),
			method: "GET",
			path: "/health",
			status: 200,
			ms: expect.any(Number),
		});
		const all = logs.join("\n");
		expect(all).not.toMatch(/hunter2|203\.0\.113\.7|token/);
	});
});

describe("HTTP entry point", { timeout: 20_000 }, () => {
	const TSX = resolve("node_modules/.bin/tsx");
	const ENTRY = resolve("src/transports/http.ts");

	it("reads .env, serves /health and logs requests as bare JSON lines on stderr", async () => {
		// Run from a scratch directory whose .env sets the port and scenario,
		// as `pnpm dev:http` would read the project's.
		const dir = mkdtempSync(join(tmpdir(), "triage-http-"));
		writeFileSync(join(dir, ".env"), "PORT=0\nSCENARIO=blast-radius\n");
		const child = spawn(TSX, [ENTRY], {
			cwd: dir,
			env: { PATH: process.env.PATH ?? "" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		const exited = new Promise((done) => child.once("exit", done));
		try {
			const url = await new Promise<string>((ready, reject) => {
				child.stderr.on("data", (chunk: Buffer) => {
					stderr += chunk.toString();
					const match = stderr.match(/at (http:\/\/127\.0\.0\.1:\d+)\/mcp/);
					if (match?.[1]) ready(match[1]);
				});
				child.once("exit", () => reject(new Error(`exited: ${stderr}`)));
			});
			const response = await fetch(`${url}/health`);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ scenario: "blast-radius" });
			expect(response.headers.get("ratelimit-limit")).toBe("60");
		} finally {
			child.kill("SIGTERM");
			await exited;
			rmSync(dir, { recursive: true, force: true });
		}
		expect(stdout).toBe("");
		expect(stderr).toMatch(
			/^triage-mcp: v\S+ serving scenario "blast-radius"/m,
		);
		const record = stderr.split("\n").find((line) => line.startsWith("{"));
		expect(JSON.parse(record ?? "")).toMatchObject({
			method: "GET",
			path: "/health",
			status: 200,
		});
	});
});
