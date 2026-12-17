import {
	hostHeaderValidation,
	originValidation,
} from "@modelcontextprotocol/hono";
import {
	createMcpHandler,
	type McpHttpHandler,
} from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { createAcknowledgementStore } from "../domain/acknowledgements.js";
import { closestMatches } from "../domain/closest.js";
import {
	SCENARIO_IDS,
	type ScenarioId,
	ScenarioIdSchema,
} from "../domain/schemas.js";
import { createServer, SERVER_NAME, SERVER_VERSION } from "../server.js";
import {
	type ClientIp,
	createRateLimiter,
	type RateLimiter,
	rateLimit,
	requestLog,
} from "./middleware.js";

// The HTTP app, without a listener: `http.ts` serves it on Node for local
// use, and `src/index.ts` exports it for Vercel. Routes:
//
//   GET  /health          version, spec revision and default scenario (FR-26)
//   *    /mcp             MCP over Streamable HTTP, default scenario (FR-22)
//   *    /mcp/:scenario   the same for one scenario (PRD OQ-5)
//
// Every route passes the Host and Origin allowlists (FR-25) and the per-IP
// rate limit. `/mcp` also answers CORS, so a browser client on a listed
// origin (MCP Inspector's web UI, say) can call it. The SDK's `createMcpHandler` does the MCP work: a fresh server
// per request for 2026-07-28 clients, and its stateless fallback for
// 2025-era clients (FR-23).

/** The MCP revision this server implements, as `/health` reports it. */
export const SPEC_REVISION = "2026-07-28";

/** PRD NFR: request bodies over 64 KB are refused with 413. */
export const MAX_BODY_BYTES = 64 * 1024;

export interface HttpAppOptions {
	/** Served at `/mcp` and reported by `/health`. */
	readonly defaultScenario: ScenarioId;
	/** Hostnames accepted in the Host header, port-agnostic. */
	readonly allowedHosts: readonly string[];
	/** Hostnames accepted in the Origin header. A request with no Origin passes. */
	readonly allowedOrigins: readonly string[];
	readonly rateLimitPerMinute: number;
	/** How to tell callers apart for the rate limit; differs per host. */
	readonly clientIp: ClientIp;
	/** One line per request, and transport errors. Never stdout. */
	readonly log: (line: string) => void;
	/** Injectable for tests (a fake clock). */
	readonly rateLimiter?: RateLimiter;
}

export interface HttpApp {
	readonly app: Hono;
	/** Ends in-flight MCP exchanges, for shutdown. */
	close(): Promise<void>;
}

const jsonRpcError = (code: number, message: string) => ({
	jsonrpc: "2.0" as const,
	error: { code, message },
	id: null,
});

export function createHttpApp(options: HttpAppOptions): HttpApp {
	const { defaultScenario, log } = options;

	// One handler per scenario, built on first use. Each keeps one
	// acknowledgement store for the life of the process (or serverless
	// instance): acknowledgements are in memory by design (FR-16).
	const handlers = new Map<ScenarioId, McpHttpHandler>();
	const handlerFor = (scenario: ScenarioId): McpHttpHandler => {
		let handler = handlers.get(scenario);
		if (handler === undefined) {
			const ackStore = createAcknowledgementStore();
			handler = createMcpHandler(() => createServer({ scenario, ackStore }), {
				legacy: "stateless",
				maxRequestBodySize: MAX_BODY_BYTES,
				onerror: (error) =>
					log(
						JSON.stringify({
							time: new Date().toISOString(),
							error: error.name,
							message: error.message.slice(0, 200),
							scenario,
						}),
					),
			});
			handlers.set(scenario, handler);
		}
		return handler;
	};

	const limiter =
		options.rateLimiter ??
		createRateLimiter({ limit: options.rateLimitPerMinute });

	const app = new Hono();
	app.use("*", requestLog(log));
	app.use("*", hostHeaderValidation([...options.allowedHosts]));
	app.use("*", originValidation([...options.allowedOrigins]));
	// After the Origin check, which has already refused any Origin not on the
	// list, and before the rate limit, so preflights don't use up the
	// caller's budget and a 429 still carries CORS headers the browser can
	// read. Requests with no Origin (claude.ai's connector, CLI clients) get
	// no CORS headers and are otherwise unaffected.
	const mcpCors = cors({
		origin: (origin) => origin || null,
		allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
		// Unset, so each preflight's requested headers are allowed: MCP
		// clients send per-call `Mcp-Param-*` headers no fixed list can name.
		exposeHeaders: [
			"Mcp-Session-Id",
			"MCP-Protocol-Version",
			"WWW-Authenticate",
			"RateLimit-Limit",
			"RateLimit-Remaining",
			"RateLimit-Reset",
			"Retry-After",
		],
		maxAge: 600,
	});
	app.use("/mcp", mcpCors);
	app.use("/mcp/*", mcpCors);
	app.use("*", rateLimit(limiter, options.clientIp));

	app.get("/health", (c) =>
		c.json({
			status: "ok",
			name: SERVER_NAME,
			version: SERVER_VERSION,
			spec_revision: SPEC_REVISION,
			scenario: defaultScenario,
			scenarios: SCENARIO_IDS,
		}),
	);

	app.all("/mcp", (c) => handlerFor(defaultScenario).fetch(c.req.raw));

	app.all("/mcp/:scenario", async (c) => {
		const requested = c.req.param("scenario");
		const parsed = ScenarioIdSchema.safeParse(requested);
		if (parsed.success) return handlerFor(parsed.data).fetch(c.req.raw);
		const suggestions = closestMatches(
			requested,
			SCENARIO_IDS.map((id) => ({ id, name: id })),
		);
		const hint =
			suggestions.length > 0
				? ` Did you mean ${suggestions.map((id) => `/mcp/${id}`).join(", ")}?`
				: "";
		return c.json(
			jsonRpcError(
				-32000,
				`Unknown scenario "${requested.slice(0, 100)}".${hint} Valid scenarios: ${SCENARIO_IDS.join(", ")}. /mcp serves ${defaultScenario}.`,
			),
			404,
		);
	});

	app.notFound((c) =>
		c.json(
			jsonRpcError(-32000, "Not found. MCP is served at /mcp; see /health."),
			404,
		),
	);

	app.onError((error, c) => {
		log(
			JSON.stringify({
				time: new Date().toISOString(),
				error: error.name,
				message: error.message.slice(0, 200),
				path: c.req.path.slice(0, 100),
			}),
		);
		return c.json(jsonRpcError(-32603, "Internal error"), 500);
	});

	return {
		app,
		close: async () => {
			await Promise.all([...handlers.values()].map((h) => h.close()));
		},
	};
}
