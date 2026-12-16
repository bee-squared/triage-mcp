import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { loadConfig, loadEnvFiles } from "../config.js";
import { loadScenarios } from "../domain/scenarios.js";
import { SERVER_NAME, SERVER_VERSION } from "../server.js";
import { createHttpApp } from "./http-app.js";

// Local HTTP entry point (`pnpm dev:http`): serves the app on Node, bound to
// 127.0.0.1. Vercel uses its own entry (PR 17), with the same app. Logs go
// to stderr, like the stdio server's.

/** Startup and fatal messages, prefixed for people reading the terminal. */
const log = (message: string): void => {
	process.stderr.write(`${SERVER_NAME}: ${message}\n`);
};

/** Request and transport-error records: bare JSON lines, one per record. */
const logJson = (line: string): void => {
	process.stderr.write(`${line}\n`);
};

try {
	// The shell wins over .env.local, which wins over .env.
	loadEnvFiles();
	const config = loadConfig();
	// Fail at startup on a bad fixture, not on the first request (FR-2).
	loadScenarios();
	const { app, close } = createHttpApp({
		defaultScenario: config.SCENARIO,
		allowedHosts: config.ALLOWED_HOSTS,
		allowedOrigins: config.ALLOWED_ORIGINS ?? config.ALLOWED_HOSTS,
		rateLimitPerMinute: config.RATE_LIMIT_PER_MINUTE,
		// Nothing in front of a local server rewrites X-Forwarded-For, so use
		// the socket's address, which a client can't fake.
		clientIp: (c) => getConnInfo(c).remote.address,
		log: logJson,
	});
	const server = serve(
		{ fetch: app.fetch, port: config.PORT, hostname: "127.0.0.1" },
		(info) =>
			log(
				`v${SERVER_VERSION} serving scenario "${config.SCENARIO}" at http://127.0.0.1:${info.port}/mcp`,
			),
	);
	server.on("error", (error) => {
		log(`error: ${error.message}`);
		process.exitCode = 1;
	});
	const shutdown = (): void => {
		void close().finally(() => server.close());
	};
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
} catch (error) {
	log(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
