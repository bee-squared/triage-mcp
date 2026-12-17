import { loadConfig } from "../config.js";
import { loadScenarios } from "../domain/scenarios.js";
import { createHttpApp, type HttpApp } from "./http-app.js";
import { forwardedClientIp } from "./middleware.js";

// Builds the HTTP app for Vercel from environment variables. `src/index.ts`
// is the entry Vercel's Hono preset finds; it only calls this, so the logic
// stays testable with a plain env object. Same app as `pnpm dev:http`; only
// the client IP and the extra allowed hostnames differ.

/**
 * Hostnames Vercel gives this deployment, from its system environment
 * variables: the deployment URL, the branch URL and the production domain.
 * They are this deployment's own names, so the Host check accepts them
 * without anyone listing them in ALLOWED_HOSTS. With a custom domain, the
 * production domain is the shortest custom one, so the production
 * `*.vercel.app` alias and any other custom domains need ALLOWED_HOSTS.
 */
export function vercelHostnames(
	env: Record<string, string | undefined>,
): string[] {
	const names = [
		env.VERCEL_URL,
		env.VERCEL_BRANCH_URL,
		env.VERCEL_PROJECT_PRODUCTION_URL,
	]
		.map((value) => value?.trim().toLowerCase() ?? "")
		// Vercel sets bare hostnames, but tolerate a scheme or port anyway: the
		// SDK's Host check compares bare hostnames only.
		.map((value) => value.replace(/^https?:\/\//, "").replace(/[:/].*$/, ""))
		.filter((value) => value.length > 0);
	return [...new Set(names)];
}

/**
 * Validates configuration and fixtures, then builds the app. Throws a
 * `ConfigError` (or a fixture error) naming the problem, which Vercel shows
 * in the function's logs.
 */
export function createVercelApp(
	env: Record<string, string | undefined> = process.env,
	log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): HttpApp {
	const config = loadConfig(env);
	// Fail on a bad fixture at cold start, not on the first tool call (FR-2).
	loadScenarios();
	const allowedHosts = [
		...new Set([...config.ALLOWED_HOSTS, ...vercelHostnames(env)]),
	];
	return createHttpApp({
		defaultScenario: config.SCENARIO,
		allowedHosts,
		// An explicit ALLOWED_ORIGINS is taken as is; unset, same-origin
		// browser clients on any of this deployment's hostnames work.
		allowedOrigins: config.ALLOWED_ORIGINS ?? allowedHosts,
		rateLimitPerMinute: config.RATE_LIMIT_PER_MINUTE,
		// Vercel's proxy overwrites X-Forwarded-For with the real client
		// address, so it can be trusted here (and only here).
		clientIp: forwardedClientIp,
		log,
	});
}
