import { existsSync, statSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { EVAL_TRACE_ROOT } from "./env.js";
import {
	failingScorers,
	formatFraction,
	formatRate,
	type Report,
	trialFailure,
} from "./report.js";

// `pnpm eval:summary`: turns a run's `report.json` into what the `evals`
// workflow publishes (plan PR 18b, FR-44, FR-46): a Markdown summary for the
// PR comment and the job summary, and a shields.io endpoint badge for the
// `badges` branch. It never calls the API and never decides pass or fail:
// `pnpm eval`'s exit code is the gate. A missing or unreadable report still
// gives a summary and a grey badge, so the workflow always has something to
// post. The entry point is evals/summary-main.ts.

/** First line of every summary, so the workflow can find and update its comment. */
export const COMMENT_MARKER = "<!-- triage-mcp:eval-summary -->";

/** The most failed trials listed. */
export const MAX_FAILED_TRIALS = 20;

/**
 * The longest summary written, in characters. GitHub rejects comments over
 * 65,536; the rest is headroom. {@link formatSummary} keeps to it whatever
 * the report holds.
 */
export const MAX_SUMMARY_LENGTH = 60_000;

/** The longest reason shown for one failed trial, counted after escaping. */
const MAX_REASON_LENGTH = 300;

// ---------- Reading report.json ----------
// The report is our own output (evals/report.ts), but it is read back from
// disk, possibly from an older run, so it is validated. Annotating the parse
// result as `Report` makes the compiler check this schema against the type.

const TrialScoreSchema = z.object({
	scorer: z.string(),
	status: z.enum(["pass", "fail", "n/a"]),
	reason: z.string(),
});

const TrialSchema = z.object({
	case_id: z.string(),
	scenario_id: z.string(),
	trial: z.number(),
	passed: z.boolean(),
	run_status: z.string().nullable(),
	stop_message: z.string().nullable(),
	error: z.string().nullable(),
	skipped_for_spend: z.boolean(),
	scores: z.array(TrialScoreSchema),
	cost_usd: z.number().nullable(),
	latency_ms: z.number().nullable(),
	trace_path: z.string().nullable(),
});

const ReportSchema = z.object({
	model: z.string(),
	judge_model: z.string(),
	threshold: z.number(),
	cases: z.array(
		z.object({
			case_id: z.string(),
			scenario_id: z.string(),
			trials: z.array(TrialSchema),
			passed_trials: z.number(),
			required_passes: z.number(),
			passed: z.boolean(),
		}),
	),
	scorers: z.array(
		z.object({
			scorer: z.string(),
			passed: z.number(),
			failed: z.number(),
			not_applicable: z.number(),
			rate: z.number().nullable(),
		}),
	),
	passed_cases: z.number(),
	pass_rate: z.number(),
	trials: z.number(),
	cost_usd: z.number(),
	unpriced_trials: z.number(),
	unpriced_requests: z.number(),
	latency_ms: z.object({ p50: z.number(), p95: z.number() }).nullable(),
	zero_tolerance_failures: z.array(
		z.object({
			case_id: z.string(),
			trial: z.number(),
			scorer: z.string(),
			reason: z.string(),
			trace_path: z.string().nullable(),
		}),
	),
	spend_limit_hit: z.boolean(),
	failures: z.array(z.string()),
	passed: z.boolean(),
});

/** A report, or why there is none. */
export type LoadedReport =
	| { readonly kind: "report"; readonly path: string; readonly report: Report }
	| { readonly kind: "missing"; readonly reason: string };

/**
 * The `report.json` path of the newest run directory under `root`, whether
 * or not the file exists, or undefined when there is no run. Run
 * directories are named by ISO time (env.ts `runDirFor`), so the name sorts
 * by start time. A newest run that stopped before writing its report is not
 * skipped for an older one: that older report could read as passing.
 */
export async function latestReportPath(
	root: string = EVAL_TRACE_ROOT,
): Promise<string | undefined> {
	if (!existsSync(root)) return undefined;
	const newest = (await readdir(root, { withFileTypes: true }))
		.filter((d) => d.isDirectory())
		.map((d) => d.name)
		.sort()
		.at(-1);
	return newest === undefined ? undefined : join(root, newest, "report.json");
}

/**
 * Loads a report from a `report.json`, a run directory, or (with no path)
 * the newest run under `root`. Never throws for a bad or missing file.
 */
export async function loadReport(
	path: string | undefined,
	root: string = EVAL_TRACE_ROOT,
): Promise<LoadedReport> {
	let file: string | undefined;
	try {
		if (path === undefined) {
			file = await latestReportPath(root);
			if (file === undefined) {
				return { kind: "missing", reason: `There is no run under ${root}.` };
			}
		} else {
			file =
				existsSync(path) && statSync(path).isDirectory()
					? join(path, "report.json")
					: path;
		}
	} catch (error) {
		// An unreadable trace folder, say: still give the fallback summary.
		return {
			kind: "missing",
			reason: `Couldn't look for a report: ${(error as Error).message}`,
		};
	}
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch {
		return {
			kind: "missing",
			reason: `${file} doesn't exist: the run stopped before writing its report.`,
		};
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch (error) {
		return {
			kind: "missing",
			reason: `${file} isn't JSON: ${(error as Error).message}`,
		};
	}
	const parsed = ReportSchema.safeParse(json);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		return {
			kind: "missing",
			reason: `${file} isn't an eval report: ${issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "invalid"}.`,
		};
	}
	const report: Report = parsed.data;
	return { kind: "report", path: file, report };
}

// ---------- Badge ----------

/** shields.io's endpoint badge format (https://shields.io/badges/endpoint-badge). */
export interface Badge {
	readonly schemaVersion: 1;
	readonly label: string;
	readonly message: string;
	readonly color: string;
	readonly cacheSeconds: number;
}

export const BADGE_LABEL = "evals";

/**
 * The README badge (FR-46): the pass rate, green only when the run passed.
 * A run the spend limit cut short is orange, since its stopped trials count
 * as failed; any other failure (threshold, zero tolerance) is red.
 */
export function buildBadge(loaded: LoadedReport): Badge {
	const base = {
		schemaVersion: 1,
		label: BADGE_LABEL,
		cacheSeconds: 3600,
	} as const;
	if (loaded.kind === "missing") {
		return { ...base, message: "no result", color: "lightgrey" };
	}
	const { report } = loaded;
	const rate = formatRate(report.pass_rate);
	if (report.passed) return { ...base, message: rate, color: "brightgreen" };
	if (report.spend_limit_hit) {
		return { ...base, message: `${rate} (spend limit)`, color: "orange" };
	}
	return { ...base, message: `${rate} failing`, color: "red" };
}

// ---------- Markdown ----------

/** How each risky character is written; every other character stays. */
const ESCAPES: Readonly<Record<string, string>> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	"@": "&#64;",
	"`": "&#96;",
	"\\": "\\\\",
	"[": "\\[",
	"]": "\\]",
	"|": "\\|",
};

/**
 * Makes text from a trial safe inside a Markdown table cell or list item.
 * Reasons can quote the model's answer, so HTML, links and images, pipes,
 * line breaks and `@mentions` (which would notify real GitHub users) are
 * neutralized. Each character is escaped on its own, so a backslash in the
 * text can't cancel the escape that follows it (`\[x](u)` stays inert).
 * The result is at most `max` characters: it is cut after escaping, only
 * between whole escapes. Bare URLs still autolink.
 */
export function escapeMarkdown(
	text: string,
	max: number = MAX_REASON_LENGTH,
): string {
	const flat = text.replace(/\s+/g, " ").trim();
	let out = "";
	for (const char of flat) {
		const piece = ESCAPES[char] ?? char;
		if (out.length + piece.length > max - 1) return `${out}…`;
		out += piece;
	}
	return out;
}

function markdownTable(rows: readonly (readonly string[])[]): string[] {
	const [head, ...body] = rows;
	if (head === undefined) return [];
	return [
		`| ${head.join(" | ")} |`,
		`|${head.map(() => " --- ").join("|")}|`,
		...body.map((row) => `| ${row.join(" | ")} |`),
	];
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

export interface SummaryOptions {
	/** Link to the workflow run, where the traces and report are uploaded. */
	readonly runUrl?: string;
}

/**
 * The PR comment and job summary: verdict and headline numbers first, then
 * why it failed, then the per-case and per-scorer tables, then up to
 * {@link MAX_FAILED_TRIALS} failed trials. Starts with {@link COMMENT_MARKER}.
 */
export function formatSummary(
	loaded: LoadedReport,
	options: SummaryOptions = {},
): string {
	const lines: string[] = [COMMENT_MARKER];
	const runLink =
		options.runUrl === undefined
			? []
			: [`Traces and \`report.json\`: [workflow run](${options.runUrl}).`];

	if (loaded.kind === "missing") {
		lines.push(
			"## Evals: no result",
			"",
			`The eval run left no report to summarize. ${escapeMarkdown(loaded.reason)}`,
			"Check the eval step's log: the run may have stopped before Evalite started (missing key, invalid cases, bad filter).",
		);
		if (runLink.length > 0) lines.push("", ...runLink);
		return `${lines.join("\n")}\n`;
	}

	const { report } = loaded;
	const verdict = report.passed ? "PASS" : "FAIL";
	const latency =
		report.latency_ms === null
			? "no trials ran"
			: `p50 ${seconds(report.latency_ms.p50)}, p95 ${seconds(report.latency_ms.p95)} per trial`;
	const unpriced = report.unpriced_trials + report.unpriced_requests;
	lines.push(
		`## Evals: ${verdict}, ${formatRate(report.pass_rate)}`,
		"",
		`**${report.passed_cases}/${report.cases.length} cases passed** (threshold ${report.threshold}%) on \`${report.model}\`, judge \`${report.judge_model}\`.`,
		`Cost $${report.cost_usd.toFixed(4)} over ${report.trials} trial${report.trials === 1 ? "" : "s"}${unpriced > 0 ? " (some requests unpriced, so the real cost is higher)" : ""}. Latency ${latency}.`,
	);
	if (runLink.length > 0) lines.push(...runLink);

	if (report.failures.length > 0) {
		lines.push(
			"",
			"**Why it failed**",
			"",
			...report.failures.map((f) => `- ${escapeMarkdown(f)}`),
		);
	}
	if (report.spend_limit_hit) {
		lines.push(
			"",
			"> The spend limit stopped trials before they ran. They count as failed, so the pass rate says more about the limit than the agent: rerun fewer cases with a filter.",
		);
	}

	lines.push(
		"",
		"### Cases",
		"",
		...markdownTable([
			["", "Case", "Trials", "Failing scorers"],
			...report.cases.map((c) => [
				c.passed ? "PASS" : "FAIL",
				`\`${escapeMarkdown(c.case_id)}\``,
				`${c.passed_trials}/${c.trials.length}`,
				escapeMarkdown(failingScorers(c)) || "-",
			]),
		]),
		"",
		"### Scorers",
		"",
		...markdownTable([
			["Scorer", "Passed", "Rate", "N/A"],
			...report.scorers.map((s) => [
				`\`${escapeMarkdown(s.scorer)}\``,
				`${s.passed}/${s.passed + s.failed}`,
				s.rate === null ? "-" : formatFraction(s.rate),
				String(s.not_applicable),
			]),
		]),
	);

	const failed = report.cases.flatMap((c) => c.trials.filter((t) => !t.passed));
	if (failed.length > 0) {
		const open = [
			"",
			`<details><summary>Failed trials (${failed.length})</summary>`,
			"",
		];
		const close = ["", "</details>"];
		// Room for the list: the budget minus everything else, including
		// the closing tag and the longest "more" line.
		const moreLine = (n: number) => `- ${n} more in \`report.json\`.`;
		let room =
			MAX_SUMMARY_LENGTH -
			joinedLength([...lines, ...open, ...close]) -
			moreLine(failed.length).length -
			1;
		const shown: string[] = [];
		for (const t of failed.slice(0, MAX_FAILED_TRIALS)) {
			const line = `- \`${escapeMarkdown(t.case_id, 100)}\` trial ${t.trial}: ${escapeMarkdown(trialFailure(t)) || "failed"}`;
			if (line.length + 1 > room) break;
			shown.push(line);
			room -= line.length + 1;
		}
		lines.push(...open, ...shown);
		if (failed.length > shown.length) {
			lines.push(moreLine(failed.length - shown.length));
		}
		lines.push(...close);
	}
	return capSummary(lines);
}

/** Length of `lines` joined with newlines, plus the final newline. */
const joinedLength = (lines: readonly string[]): number =>
	lines.reduce((n, line) => n + line.length + 1, 0);

/**
 * Joins the summary and, as a last guard, keeps it under
 * {@link MAX_SUMMARY_LENGTH}: whole lines are dropped from the end and a
 * notice added. Only a report with very many cases gets here; the failed
 * trials list keeps to the budget on its own.
 */
function capSummary(lines: readonly string[]): string {
	if (joinedLength(lines) <= MAX_SUMMARY_LENGTH) return `${lines.join("\n")}\n`;
	const notice = [
		"",
		"_Summary cut to fit a GitHub comment: see `report.json` in the workflow run._",
	];
	const kept: string[] = [];
	let length = joinedLength(notice);
	for (const line of lines) {
		if (length + line.length + 1 > MAX_SUMMARY_LENGTH) break;
		kept.push(line);
		length += line.length + 1;
	}
	return `${[...kept, ...notice].join("\n")}\n`;
}

// ---------- CLI ----------

export const USAGE = `Usage: pnpm eval:summary [report] [options]

Summarizes an eval run's report.json as Markdown and a shields.io badge.
[report] is a report.json or a run directory (default: the newest run under
${EVAL_TRACE_ROOT}). Exits 0 once the outputs are written, even when the run
failed or left no report: pnpm eval's exit code is the gate.

Options:
  --markdown <file>   write the Markdown summary here (default: stdout)
  --badge <file>      write the badge JSON here
  --run-url <url>     link to the workflow run in the summary
  -h, --help          show this help`;

export interface SummaryIo {
	readonly stdout: { write(text: string): unknown };
	readonly stderr: { write(text: string): unknown };
	/** Parent of the run directories (default `.traces/eval`). */
	readonly traceRoot?: string;
}

/** Runs `pnpm eval:summary`: 0 written, 1 couldn't write, 2 bad arguments. */
export async function main(
	argv: readonly string[],
	io: SummaryIo,
): Promise<number> {
	let parsed: ReturnType<typeof parse>;
	try {
		parsed = parse(argv);
	} catch (error) {
		io.stderr.write(`${(error as Error).message}\n\n${USAGE}\n`);
		return 2;
	}
	const { values, positionals } = parsed;
	if (values.help) {
		io.stdout.write(`${USAGE}\n`);
		return 0;
	}
	if (positionals.length > 1) {
		io.stderr.write(
			`Give at most one report, got ${positionals.length}.\n\n${USAGE}\n`,
		);
		return 2;
	}
	for (const flag of ["markdown", "badge", "run-url"] as const) {
		if (values[flag]?.trim() === "") {
			io.stderr.write(`--${flag} needs a value.\n\n${USAGE}\n`);
			return 2;
		}
	}
	const runUrl = values["run-url"];
	if (runUrl !== undefined && !/^https?:\/\/\S+$/.test(runUrl)) {
		io.stderr.write(`--run-url must be an http(s) URL, got "${runUrl}".\n`);
		return 2;
	}

	const loaded = await loadReport(positionals[0], io.traceRoot);
	if (loaded.kind === "missing") io.stderr.write(`${loaded.reason}\n`);
	const markdown = formatSummary(
		loaded,
		runUrl === undefined ? {} : { runUrl },
	);
	try {
		if (values.markdown === undefined) io.stdout.write(markdown);
		else await writeFile(values.markdown, markdown, "utf8");
		if (values.badge !== undefined) {
			await writeFile(
				values.badge,
				`${JSON.stringify(buildBadge(loaded), null, "\t")}\n`,
				"utf8",
			);
		}
	} catch (error) {
		io.stderr.write(
			`Couldn't write the summary: ${(error as Error).message}\n`,
		);
		return 1;
	}
	return 0;
}

function parse(argv: readonly string[]) {
	return parseArgs({
		args: [...argv],
		allowPositionals: true,
		options: {
			markdown: { type: "string" },
			badge: { type: "string" },
			"run-url": { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
}
