import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	buildReport,
	type EvaliteOutput,
	formatReport,
	type Report,
} from "../../evals/report.js";
import {
	BADGE_LABEL,
	buildBadge,
	COMMENT_MARKER,
	escapeMarkdown,
	formatSummary,
	type LoadedReport,
	latestReportPath,
	loadReport,
	MAX_FAILED_TRIALS,
	MAX_SUMMARY_LENGTH,
	main,
} from "../../evals/summary.js";
import sample from "../fixtures/evalite-output.json" with { type: "json" };

// `pnpm eval:summary` (plan PR 18b): the PR comment and README badge built
// from report.json. Reports come from the same sample Evalite run as
// eval-report.test.ts: S1 and S3 pass, the spend limit stopped S4.

const MODEL = "claude-sonnet-5-5";
const copy = (): EvaliteOutput => structuredClone(sample) as EvaliteOutput;

/** The sample report (fails: S4 stopped by the spend limit). */
const spendLimited = () => buildReport(copy(), { model: MODEL });

/** The sample without S4: every case passes. */
function passing() {
	const json = copy();
	json.suites = json.suites.filter((s) => !s.name.startsWith("S4"));
	return buildReport(json, { model: MODEL });
}

/** The passing sample with one zero-tolerance failure. */
function hallucinated() {
	const json = copy();
	json.suites = json.suites.filter((s) => !s.name.startsWith("S4"));
	const score = json.suites[0]?.evals[0]?.scores.find(
		(s) => s.name === "no_hallucinated_ids",
	);
	if (!score) throw new Error("sample has no no_hallucinated_ids score");
	score.score = 0;
	score.metadata = {
		status: "fail",
		reason: "INC-9999 isn't a known incident <script>|@someone",
	};
	return buildReport(json, { model: MODEL });
}

const loaded = (report = passing()): LoadedReport => ({
	kind: "report",
	path: "report.json",
	report,
});

async function tempRoot(): Promise<string> {
	return mkdtemp(join(tmpdir(), "eval-summary-"));
}

async function writeRun(root: string, name: string, body: unknown) {
	const dir = join(root, name);
	await mkdir(dir, { recursive: true });
	const path = join(dir, "report.json");
	await writeFile(
		path,
		typeof body === "string" ? body : JSON.stringify(body),
		"utf8",
	);
	return { dir, path };
}

function capture() {
	let out = "";
	let err = "";
	return {
		stdout: { write: (t: string) => (out += t) },
		stderr: { write: (t: string) => (err += t) },
		out: () => out,
		err: () => err,
	};
}

describe("buildBadge", () => {
	it("is green with the pass rate when the run passed", () => {
		expect(buildBadge(loaded())).toEqual({
			schemaVersion: 1,
			label: BADGE_LABEL,
			message: "100%",
			color: "brightgreen",
			cacheSeconds: 3600,
		});
	});

	it("is orange when the spend limit cut the run short", () => {
		const badge = buildBadge(loaded(spendLimited()));
		expect(badge.message).toBe("66.7% (spend limit)");
		expect(badge.color).toBe("orange");
	});

	it("is red for any other failure, even at a 100% pass rate", () => {
		const report = hallucinated();
		expect(report.pass_rate).toBe(100);
		const badge = buildBadge(loaded(report));
		expect(badge.message).toBe("100% failing");
		expect(badge.color).toBe("red");
	});

	it("is grey when there is no report", () => {
		const badge = buildBadge({ kind: "missing", reason: "none" });
		expect(badge).toMatchObject({ message: "no result", color: "lightgrey" });
	});
});

describe("formatSummary", () => {
	it("starts with the marker, then the verdict and the numbers", () => {
		const text = formatSummary(loaded(), {
			runUrl: "https://github.com/o/r/actions/runs/1",
		});
		const lines = text.split("\n");
		expect(lines[0]).toBe(COMMENT_MARKER);
		expect(lines[1]).toBe("## Evals: PASS, 100%");
		expect(text).toContain(
			"**2/2 cases passed** (threshold 85%) on `claude-sonnet-5-5`, judge `claude-sonnet-5-5`.",
		);
		expect(text).toMatch(/Cost \$0\.0360 over 6 trials\. Latency p50 /);
		expect(text).toContain(
			"[workflow run](https://github.com/o/r/actions/runs/1)",
		);
		expect(text).not.toContain("Why it failed");
		expect(text).not.toContain("Failed trials");
	});

	it("tables every case and scorer", () => {
		const text = formatSummary(loaded(spendLimited()));
		expect(text).toContain("| PASS | `s1-checkout-slow` | 3/3 | - |");
		expect(text).toContain(
			"| FAIL | `s4-is-billing-v2-down` | 0/3 | not run (3) |",
		);
		expect(text).toContain("| `root_cause` | 3/3 | 100% | 3 |");
		expect(text).toContain("| --- | --- | --- | --- |");
	});

	it("says why the run failed and lists the failed trials", () => {
		const text = formatSummary(loaded(spendLimited()));
		expect(text).toContain("## Evals: FAIL, 66.7%");
		expect(text).toContain("- Pass rate 66.7% is below the 85% threshold.");
		expect(text).toContain("- The spend limit stopped 3 trials from running.");
		expect(text).toContain("> The spend limit stopped trials");
		expect(text).toContain("<summary>Failed trials (3)</summary>");
		expect(text).toMatch(
			/- `s4-is-billing-v2-down` trial 1: Spend limit reached/,
		);
	});

	it("neutralizes HTML, pipes and mentions from trial reasons", () => {
		const text = formatSummary(loaded(hallucinated()));
		expect(text).toContain("no_hallucinated_ids: INC-9999 isn't a known");
		expect(text).toContain("&lt;script&gt;\\|&#64;someone");
		expect(text).not.toContain("<script>");
		expect(text).not.toContain("@someone");
	});

	it(`lists at most ${MAX_FAILED_TRIALS} failed trials`, () => {
		const report = spendLimited();
		const s4 = report.cases.find((c) => c.case_id === "s4-is-billing-v2-down");
		if (!s4) throw new Error("no S4 case");
		const many = {
			...report,
			cases: [
				{
					...s4,
					trials: Array.from({ length: 25 }, (_, i) => ({
						...(s4.trials[0] as (typeof s4.trials)[number]),
						trial: i + 1,
					})),
				},
			],
		};
		const text = formatSummary(loaded(many));
		expect(text).toContain("Failed trials (25)");
		expect(text).toContain("trial 20:");
		expect(text).not.toContain("trial 21:");
		expect(text).toContain("- 5 more in `report.json`.");
	});

	it("rounds scorer rates as the terminal scorecard does", () => {
		const report: Report = {
			...passing(),
			scorers: [
				{
					scorer: "claims",
					passed: 23,
					failed: 57,
					not_applicable: 0,
					rate: 23 / 80,
				},
			],
		};
		expect(formatSummary(loaded(report))).toContain(
			"| `claims` | 23/80 | 28.8% | 0 |",
		);
		expect(formatReport(report)).toMatch(/claims\s+23\/80\s+28\.8%/);
	});

	it(`stays under ${MAX_SUMMARY_LENGTH} characters with long, entity-heavy failures`, () => {
		const report = spendLimited();
		const s4 = report.cases.find((c) => c.case_id === "s4-is-billing-v2-down");
		if (!s4) throw new Error("no S4 case");
		const heavy = "@&<>|".repeat(2000);
		const trial = {
			...(s4.trials[0] as (typeof s4.trials)[number]),
			case_id: `case-${"@".repeat(3000)}`,
			error: heavy,
		};
		const many: Report = {
			...report,
			// Enough cases that the tables alone overflow the budget.
			cases: Array.from({ length: 400 }, (_, i) => ({
				...s4,
				case_id: `case-${i}-${"@".repeat(200)}`,
				trials: [{ ...trial, trial: i + 1 }],
			})),
			failures: [heavy],
		};
		const text = formatSummary(loaded(many));
		expect(text.length).toBeLessThanOrEqual(MAX_SUMMARY_LENGTH);
		expect(text.startsWith(COMMENT_MARKER)).toBe(true);
		expect(text).toMatch(/Summary cut to fit a GitHub comment/);
	});

	it("drops failed trials that don't fit, and says how many", () => {
		const report = spendLimited();
		const s4 = report.cases.find((c) => c.case_id === "s4-is-billing-v2-down");
		if (!s4) throw new Error("no S4 case");
		const long: Report = {
			...report,
			// Padding that leaves room for only a few trial lines.
			failures: Array.from({ length: 190 }, () => "&".repeat(300)),
			cases: [
				{
					...s4,
					trials: Array.from({ length: 20 }, (_, i) => ({
						...(s4.trials[0] as (typeof s4.trials)[number]),
						trial: i + 1,
						error: "&".repeat(300),
					})),
				},
			],
		};
		const text = formatSummary(loaded(long));
		expect(text.length).toBeLessThanOrEqual(MAX_SUMMARY_LENGTH);
		expect(text).toMatch(/- \d+ more in `report\.json`\.\n\n<\/details>\n$/);
		expect(text).not.toContain("Summary cut");
	});

	it("explains a missing report instead of failing", () => {
		const text = formatSummary(
			{ kind: "missing", reason: "No run has a report.json." },
			{ runUrl: "https://example.test/run" },
		);
		expect(text.split("\n")[0]).toBe(COMMENT_MARKER);
		expect(text).toContain("## Evals: no result");
		expect(text).toContain("No run has a report.json.");
		expect(text).toContain("[workflow run](https://example.test/run)");
	});
});

describe("escapeMarkdown", () => {
	it("flattens whitespace and cuts long text", () => {
		expect(escapeMarkdown("a\n\n b\tc")).toBe("a b c");
		const long = escapeMarkdown("x".repeat(500), 10);
		expect(long).toBe(`${"x".repeat(9)}…`);
	});

	it("escapes entities before adding its own", () => {
		expect(escapeMarkdown("a & b `c`")).toBe("a &amp; b &#96;c&#96;");
	});

	it("disarms links and images, even after a backslash", () => {
		expect(escapeMarkdown("[click](https://example.test/x)")).toBe(
			"\\[click\\](https://example.test/x)",
		);
		expect(escapeMarkdown("![x](https://example.test/p.png)")).toBe(
			"!\\[x\\](https://example.test/p.png)",
		);
		// The text's own backslash is doubled, so the bracket stays escaped.
		expect(escapeMarkdown("\\[click](u)")).toBe("\\\\\\[click\\](u)");
		expect(escapeMarkdown("\\![x](u)")).toBe("\\\\!\\[x\\](u)");
	});

	it("cuts after escaping, between whole escapes", () => {
		const out = escapeMarkdown("@".repeat(500));
		expect(out.length).toBeLessThanOrEqual(300);
		expect(out).toMatch(/^(&#64;)+…$/);
		// Room for one more character, not a whole entity: it is left out.
		expect(escapeMarkdown("a<b", 5)).toBe("a…");
		expect(escapeMarkdown("a[b", 4)).toBe("a\\[…");
	});
});

describe("loadReport", () => {
	it("reads a report.json, or the one in a run directory", async () => {
		const root = await tempRoot();
		const { dir, path } = await writeRun(root, "run", passing());
		for (const target of [path, dir]) {
			const result = await loadReport(target, root);
			expect(result.kind).toBe("report");
			if (result.kind === "report") {
				expect(result.path).toBe(path);
				expect(result.report.passed).toBe(true);
			}
		}
	});

	it("defaults to the newest run", async () => {
		const root = await tempRoot();
		await writeRun(root, "2026-12-01T10-00-00-000Z", spendLimited());
		const { path } = await writeRun(
			root,
			"2026-12-02T10-00-00-000Z",
			passing(),
		);
		expect(await latestReportPath(root)).toBe(path);
		const result = await loadReport(undefined, root);
		expect(result.kind === "report" && result.path).toBe(path);
	});

	it("never falls back to an older report when the newest run has none", async () => {
		const root = await tempRoot();
		await writeRun(root, "2026-12-02T10-00-00-000Z", passing());
		// Newer, but the run stopped before writing its report.
		const newest = join(root, "2026-12-03T10-00-00-000Z");
		await mkdir(newest);
		expect(await latestReportPath(root)).toBe(join(newest, "report.json"));
		const result = await loadReport(undefined, root);
		expect(result).toMatchObject({
			kind: "missing",
			reason: expect.stringMatching(/stopped before writing its report/),
		});
		expect(buildBadge(result).color).toBe("lightgrey");
	});

	it("gives a missing result when the trace folder can't be read", async () => {
		const root = await tempRoot();
		// A file where the folder should be: readdir throws ENOTDIR.
		const file = join(root, "not-a-dir");
		await writeFile(file, "", "utf8");
		expect(await loadReport(undefined, file)).toMatchObject({
			kind: "missing",
			reason: expect.stringMatching(/^Couldn't look for a report: /),
		});
	});

	it("reports a missing root, file, bad JSON or the wrong shape", async () => {
		const root = await tempRoot();
		expect(await loadReport(undefined, join(root, "nope"))).toMatchObject({
			kind: "missing",
			reason: expect.stringMatching(/There is no run under/),
		});
		expect(await loadReport(join(root, "none.json"), root)).toMatchObject({
			kind: "missing",
			reason: expect.stringMatching(/doesn't exist/),
		});
		const bad = await writeRun(root, "bad", "{not json");
		expect(await loadReport(bad.path, root)).toMatchObject({
			kind: "missing",
			reason: expect.stringMatching(/isn't JSON/),
		});
		const shape = await writeRun(root, "shape", { passed: true });
		expect(await loadReport(shape.path, root)).toMatchObject({
			kind: "missing",
			reason: expect.stringMatching(/isn't an eval report: model: /),
		});
	});
});

describe("main", () => {
	it("writes the Markdown and badge files and exits 0", async () => {
		const root = await tempRoot();
		await writeRun(root, "run", spendLimited());
		const io = capture();
		const markdown = join(root, "summary.md");
		const badge = join(root, "badge.json");
		const code = await main(
			[
				"--markdown",
				markdown,
				"--badge",
				badge,
				"--run-url",
				"https://github.com/o/r/actions/runs/7",
			],
			{ ...io, traceRoot: root },
		);
		expect(code).toBe(0);
		expect(io.out()).toBe("");
		expect(await readFile(markdown, "utf8")).toContain("## Evals: FAIL");
		expect(JSON.parse(await readFile(badge, "utf8"))).toMatchObject({
			message: "66.7% (spend limit)",
		});
	});

	it("prints to stdout without --markdown", async () => {
		const root = await tempRoot();
		const { path } = await writeRun(root, "run", passing());
		const io = capture();
		expect(await main([path], { ...io, traceRoot: root })).toBe(0);
		expect(io.out()).toContain("## Evals: PASS, 100%");
	});

	it("still writes a summary and a grey badge with no report", async () => {
		const root = await tempRoot();
		const io = capture();
		const badge = join(root, "badge.json");
		expect(await main(["--badge", badge], { ...io, traceRoot: root })).toBe(0);
		expect(io.out()).toContain("## Evals: no result");
		expect(io.err()).toMatch(/There is no run under/);
		expect(JSON.parse(await readFile(badge, "utf8")).color).toBe("lightgrey");
	});

	it("exits 1 when it can't write", async () => {
		const root = await tempRoot();
		const io = capture();
		const code = await main(
			["--markdown", join(root, "missing-dir", "out.md")],
			{ ...io, traceRoot: root },
		);
		expect(code).toBe(1);
		expect(io.err()).toMatch(/Couldn't write the summary/);
	});

	it.each([
		[["--nope"]],
		[["a", "b"]],
		[["--markdown", " "]],
		[["--run-url", "javascript:alert(1)"]],
	])("exits 2 on bad arguments: %j", async (argv) => {
		const io = capture();
		expect(await main(argv, { ...io, traceRoot: await tempRoot() })).toBe(2);
		expect(io.err()).not.toBe("");
	});

	it("prints help", async () => {
		const io = capture();
		expect(await main(["--help"], io)).toBe(0);
		expect(io.out()).toMatch(/^Usage: pnpm eval:summary/);
	});

	it("runs as `pnpm eval:summary` from its entry point", async () => {
		const root = await tempRoot();
		const { path } = await writeRun(root, "run", passing());
		const result = spawnSync(
			process.execPath,
			["--import", "tsx", resolve("evals/summary-main.ts"), path],
			{ encoding: "utf8" },
		);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("## Evals: PASS");
	});
});
