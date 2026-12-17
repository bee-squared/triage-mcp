import { afterEach, describe, expect, it } from "vitest";
import { ConfigError } from "../../src/config.js";
import type { HttpApp } from "../../src/transports/http-app.js";
import {
	createVercelApp,
	vercelHostnames,
} from "../../src/transports/vercel.js";

// The Vercel entry's app, driven in process with the system environment
// variables Vercel sets on a deployment.

const VERCEL_ENV = {
	VERCEL_URL: "triage-mcp-abc123-team.vercel.app",
	VERCEL_BRANCH_URL: "triage-mcp-git-main-team.vercel.app",
	VERCEL_PROJECT_PRODUCTION_URL: "triage-mcp.vercel.app",
};

let current: HttpApp | undefined;
let logs: string[] = [];

afterEach(async () => {
	await current?.close();
	current = undefined;
	logs = [];
});

function makeApp(env: Record<string, string | undefined>): HttpApp {
	current = createVercelApp(env, (line) => logs.push(line));
	return current;
}

const health = (
	app: HttpApp,
	host: string,
	headers: Record<string, string> = {},
): Promise<Response> =>
	Promise.resolve(
		app.app.request(`https://${host}/health`, {
			headers: { host, ...headers },
		}),
	);

describe("vercelHostnames", () => {
	it("collects the deployment, branch and production hostnames", () => {
		expect(vercelHostnames(VERCEL_ENV)).toEqual([
			"triage-mcp-abc123-team.vercel.app",
			"triage-mcp-git-main-team.vercel.app",
			"triage-mcp.vercel.app",
		]);
	});

	it("drops unset values and duplicates, and strips a scheme or port", () => {
		expect(
			vercelHostnames({
				VERCEL_URL: "https://Triage-MCP.vercel.app:443/",
				VERCEL_BRANCH_URL: "",
				VERCEL_PROJECT_PRODUCTION_URL: "triage-mcp.vercel.app",
			}),
		).toEqual(["triage-mcp.vercel.app"]);
		expect(vercelHostnames({})).toEqual([]);
	});
});

describe("createVercelApp", () => {
	it("accepts the deployment's own hostnames with no ALLOWED_HOSTS set", async () => {
		const app = makeApp(VERCEL_ENV);
		for (const host of vercelHostnames(VERCEL_ENV)) {
			expect((await health(app, host)).status).toBe(200);
		}
		expect((await health(app, "evil.example.com")).status).toBe(403);
	});

	it("adds ALLOWED_HOSTS, for a custom domain", async () => {
		const app = makeApp({ ...VERCEL_ENV, ALLOWED_HOSTS: "triage.example.com" });
		expect((await health(app, "triage.example.com")).status).toBe(200);
		expect((await health(app, "triage-mcp.vercel.app")).status).toBe(200);
	});

	it("takes an explicit ALLOWED_ORIGINS as is", async () => {
		const app = makeApp({ ...VERCEL_ENV, ALLOWED_ORIGINS: "app.example.com" });
		const host = "triage-mcp.vercel.app";
		const listed = await health(app, host, {
			origin: "https://app.example.com",
		});
		expect(listed.status).toBe(200);
		const own = await health(app, host, { origin: `https://${host}` });
		expect(own.status).toBe(403);
	});

	it("serves SCENARIO and rate-limits by X-Forwarded-For", async () => {
		const app = makeApp({
			...VERCEL_ENV,
			SCENARIO: "blast-radius",
			RATE_LIMIT_PER_MINUTE: "1",
		});
		const host = "triage-mcp.vercel.app";
		const first = await health(app, host, { "x-forwarded-for": "203.0.113.7" });
		expect(await first.json()).toMatchObject({ scenario: "blast-radius" });
		const again = await health(app, host, { "x-forwarded-for": "203.0.113.7" });
		expect(again.status).toBe(429);
		const other = await health(app, host, { "x-forwarded-for": "203.0.113.8" });
		expect(other.status).toBe(200);
		expect(logs.map((line) => JSON.parse(line).status)).toEqual([
			200, 429, 200,
		]);
	});

	it("throws a ConfigError naming a bad variable", () => {
		expect(() => createVercelApp({ SCENARIO: "nope" })).toThrow(ConfigError);
		expect(() => createVercelApp({ SCENARIO: "nope" })).toThrow(/SCENARIO/);
	});
});

describe("src/index.ts (the entry Vercel's Hono preset serves)", () => {
	it("default-exports a Hono app built from the environment", async () => {
		const { default: app } = await import("../../src/index.js");
		expect(typeof app.fetch).toBe("function");
		const response = await app.request("http://localhost/health", {
			headers: { host: "localhost" },
		});
		expect(response.status).toBe(200);
	});
});
