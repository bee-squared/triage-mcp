import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/config.js";

describe("loadConfig", () => {
	it("applies defaults when nothing is set (FR-5)", () => {
		expect(loadConfig({})).toEqual({
			SCENARIO: "checkout-latency",
			ALLOWED_HOSTS: ["localhost", "127.0.0.1"],
			RATE_LIMIT_PER_MINUTE: 60,
			PORT: 3000,
		});
	});

	it("treats empty values as unset, as in .env.example", () => {
		const config = loadConfig({ ANTHROPIC_API_KEY: "", SCENARIO: " " });
		expect(config.ANTHROPIC_API_KEY).toBeUndefined();
		expect(config.SCENARIO).toBe("checkout-latency");
	});

	it("parses values", () => {
		expect(
			loadConfig({
				SCENARIO: "blast-radius",
				ANTHROPIC_API_KEY: "test-key",
				ALLOWED_HOSTS: " triage.example.com , localhost,",
				ALLOWED_ORIGINS: "app.example.com",
				RATE_LIMIT_PER_MINUTE: "120",
				PORT: "0",
			}),
		).toEqual({
			SCENARIO: "blast-radius",
			ANTHROPIC_API_KEY: "test-key",
			ALLOWED_HOSTS: ["triage.example.com", "localhost"],
			ALLOWED_ORIGINS: ["app.example.com"],
			RATE_LIMIT_PER_MINUTE: 120,
			PORT: 0,
		});
	});

	it("names the variable and the accepted values for a bad scenario", () => {
		expect(() => loadConfig({ SCENARIO: "billing-v2" })).toThrow(ConfigError);
		expect(() => loadConfig({ SCENARIO: "billing-v2" })).toThrow(
			/SCENARIO: .*checkout-latency.*blast-radius/,
		);
	});

	it("rejects a bad rate limit, port and an empty host list", () => {
		expect(() => loadConfig({ PORT: "70000" })).toThrow(/PORT: /);
		expect(() => loadConfig({ RATE_LIMIT_PER_MINUTE: "lots" })).toThrow(
			/RATE_LIMIT_PER_MINUTE: /,
		);
		expect(() => loadConfig({ ALLOWED_HOSTS: ",," })).toThrow(
			/ALLOWED_HOSTS: must list at least one host/,
		);
	});

	it("lowercases allowlist entries and accepts bracketed IPv6 and extension wildcards", () => {
		const config = loadConfig({
			ALLOWED_HOSTS: "Triage.Example.com, [::1]",
			ALLOWED_ORIGINS: "app.example.com, moz-extension://*",
		});
		expect(config.ALLOWED_HOSTS).toEqual(["triage.example.com", "[::1]"]);
		expect(config.ALLOWED_ORIGINS).toEqual([
			"app.example.com",
			"moz-extension://*",
		]);
	});

	it("rejects allowlist entries the Host and Origin checks could never match", () => {
		for (const [name, value] of [
			["ALLOWED_ORIGINS", "https://app.example.com"],
			["ALLOWED_ORIGINS", "https://*"],
			["ALLOWED_HOSTS", "localhost:3000"],
			["ALLOWED_HOSTS", "example.com/mcp"],
			["ALLOWED_HOSTS", "::1"],
			["ALLOWED_HOSTS", "moz-extension://*"],
		] as const) {
			expect(() => loadConfig({ [name]: value })).toThrow(
				new RegExp(`${name}: .*must be a bare hostname`),
			);
		}
	});
});
