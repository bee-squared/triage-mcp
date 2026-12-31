import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCORER_NAMES } from "../../evals/scorers/index.js";
import { JUDGE_SCORER_NAME } from "../../evals/scorers/judge.js";
import { SCENARIO_IDS } from "../../src/domain/schemas.js";
import { connect, type Harness } from "./harness.js";

// The docs are written by hand, so these tests compare them with the running
// server and the eval suite. They check that names are present and links
// resolve, not that the prose is right.

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

const api = read("docs/API.md");
const evals = read("EVALS.md");

/** The text under a heading, up to the next heading of any level. */
function section(markdown: string, heading: string): string {
	const start = markdown.indexOf(`\n${heading}\n`);
	if (start === -1) return "";
	const body = markdown.slice(start + heading.length + 2);
	const end = body.search(/^#{1,6} /m);
	return end === -1 ? body : body.slice(0, end);
}

describe("docs/API.md", () => {
	let harness: Harness;
	beforeAll(async () => {
		harness = await connect();
	});
	afterAll(() => harness.close());

	it("documents exactly the server's tools", async () => {
		const { tools } = await harness.client.listTools();
		const documented = [...api.matchAll(/^### ([a-z]+(?:_[a-z]+)+)$/gm)].map(
			(m) => m[1],
		);
		expect(documented.sort()).toEqual(tools.map((t) => t.name).sort());
	});

	it("lists each tool's inputs exactly, and its required outputs", async () => {
		const { tools } = await harness.client.listTools();
		for (const tool of tools) {
			const text = section(api, `### ${tool.name}`);
			const inputs = [...text.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]);
			expect(inputs.sort(), `${tool.name} inputs`).toEqual(
				Object.keys(tool.inputSchema.properties ?? {}).sort(),
			);
			const returns = text.slice(text.indexOf("**Returns:**"));
			for (const field of (tool.outputSchema?.required ?? []) as string[]) {
				expect(returns, `${tool.name} output ${field}`).toMatch(
					new RegExp(`\`${field}(?:\\[\\])?\``),
				);
			}
		}
	});

	it("documents the resources, the prompt and every scenario", async () => {
		const { client } = harness;
		const { resourceTemplates } = await client.listResourceTemplates();
		const { prompts } = await client.listPrompts();
		expect(api).toContain("`catalog://services`");
		for (const t of resourceTemplates) {
			expect(api).toContain(`\`${t.uriTemplate}\``);
		}
		for (const p of prompts) expect(api).toContain(`\`${p.name}\``);
		const scenarios = section(api, "### Scenarios");
		for (const id of SCENARIO_IDS) expect(scenarios).toContain(`| \`${id}\``);
	});

	it("quotes real tool output", async () => {
		const quoted = [...api.matchAll(/```text\n([\s\S]*?)\n```/g)].map(
			(m) => m[1],
		);
		const results = await Promise.all([
			harness.call("get_service_health"),
			harness.call("get_service_health", { service: "billing-v2" }),
		]);
		expect(quoted).toEqual(
			results.map((r) =>
				r.content[0]?.type === "text" ? r.content[0].text : "",
			),
		);
	});
});

describe("EVALS.md", () => {
	it("lists every scenario with its number of cases", () => {
		let total = 0;
		for (const id of SCENARIO_IDS) {
			const cases = JSON.parse(read(`evals/cases/${id}.json`)) as unknown[];
			total += cases.length;
			expect(evals).toContain(`| \`${id}\` | ${cases.length} |`);
		}
		expect(evals).toContain(`There are ${total} cases.`);
		expect(read("README.md")).toContain(`${total} cases in`);
	});

	it("lists the scorers the evals run, in order, as evals/README.md does", () => {
		const names = (text: string) =>
			[...text.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]);
		expect(names(section(evals, "## Scorers"))).toEqual([
			...SCORER_NAMES,
			JUDGE_SCORER_NAME,
		]);
		// evals/README.md covers the judge in its own section.
		const reference = read("evals/README.md");
		expect(names(section(reference, "## Scorers"))).toEqual([...SCORER_NAMES]);
	});
});

describe("relative links", () => {
	it.each(["README.md", "EVALS.md", "docs/API.md", "evals/README.md"])(
		"resolve in %s",
		(path) => {
			const links = [...read(path).matchAll(/\]\((?!https?:)([^)]+)\)/g)];
			expect(links.length).toBeGreaterThan(0);
			for (const [, link = ""] of links) {
				const [file = "", anchor] = link.split("#");
				const target = file === "" ? path : resolve(root, dirname(path), file);
				expect(existsSync(resolve(root, target)), link).toBe(true);
				if (anchor === undefined) continue;
				const anchors = [...read(target).matchAll(/^#{1,6} (.+)$/gm)].map((m) =>
					(m[1] ?? "")
						.toLowerCase()
						.replace(/[^\w\s-]/g, "")
						.replace(/\s/g, "-"),
				);
				expect(anchors, link).toContain(anchor);
			}
		},
	);
});
