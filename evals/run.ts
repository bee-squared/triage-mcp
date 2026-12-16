import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
	AGENT_MODELS,
	type AgentModel,
	DEFAULT_MODEL,
	isAgentModel,
} from "../src/agent/pricing.js";
import { hasCredentials, MISSING_KEY_MESSAGE } from "../src/cli/triage-cli.js";
import { FixtureError } from "../src/domain/fixtures.js";
import { loadCases } from "./cases.js";
import {
	DEFAULT_MAX_COST_USD,
	EVAL_ENV,
	filterCases,
	MAX_COST_CEILING_USD,
	parseMaxCost,
	runDirFor,
	unmatchedTerms,
} from "./env.js";
import { ledgerPath, readLedger } from "./ledger.js";
import {
	buildReport,
	DEFAULT_THRESHOLD,
	exitCodeFor,
	formatReport,
} from "./report.js";
import type { EvalCase } from "./schema.js";

// `pnpm eval`: checks the key and the cases, runs Evalite once with the
// options passed to its workers as environment variables, then builds the
// scorecard from Evalite's JSON and sets the exit code (FR-40, FR-41).
// The entry point is evals/main.ts; this file holds the logic so tests can
// run it with a fake Evalite.

export const USAGE = `Usage: pnpm eval [options]

Runs the eval suite: every case 3 times against the agent, then prints the
scorecard. Exits 1 when the pass rate is below the threshold, any
no_hallucinated_ids or guardrail check fails, or the spend limit stops a trial.

Options:
  --filter <ids>      comma-separated case IDs or prefixes (s1, s1-checkout-slow)
  --model <id>        ${AGENT_MODELS.join(", ")} (default ${DEFAULT_MODEL})
  --threshold <pct>   pass-rate threshold in percent (default ${DEFAULT_THRESHOLD})
  --max-cost <usd>    stop calling the API once this much is spent, at most
                      $${MAX_COST_CEILING_USD} (default $EVAL_MAX_COST_USD, else $${DEFAULT_MAX_COST_USD})
  -h, --help          show this help

Needs ANTHROPIC_API_KEY (in .env.local, .env or the environment). Each run costs money.`;

export interface RunOptions {
	readonly filter: string | undefined;
	readonly model: AgentModel;
	readonly threshold: number;
	readonly maxCostUsd: number;
}

export type ParseResult =
	| { readonly kind: "run"; readonly options: RunOptions }
	| { readonly kind: "help" }
	| { readonly kind: "error"; readonly message: string };

type Env = Record<string, string | undefined>;

export function parseRunArgs(argv: readonly string[], env: Env): ParseResult {
	let values: ReturnType<typeof parse>["values"];
	try {
		({ values } = parse(argv));
	} catch (error) {
		return { kind: "error", message: (error as Error).message };
	}
	if (values.help) return { kind: "help" };

	const model = values.model ?? env[EVAL_ENV.model] ?? DEFAULT_MODEL;
	if (!isAgentModel(model)) {
		return {
			kind: "error",
			message: `Unknown model "${model}". Use one of: ${AGENT_MODELS.join(", ")}.`,
		};
	}
	// Number("") is 0, so a blank operand would silently pass every run.
	const threshold =
		values.threshold === undefined
			? DEFAULT_THRESHOLD
			: values.threshold.trim() === ""
				? Number.NaN
				: Number(values.threshold);
	if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
		return {
			kind: "error",
			message: `--threshold must be a percentage from 0 to 100, got "${values.threshold}".`,
		};
	}
	// A blank flag is a mistake; a blank variable (as in .env.example) means
	// the default.
	const maxCostFlag = values["max-cost"];
	const maxCost =
		maxCostFlag === undefined
			? parseMaxCost(env[EVAL_ENV.maxCost])
			: maxCostFlag.trim() === ""
				? {
						error: `--max-cost must be a positive number of US dollars, got "${maxCostFlag}".`,
					}
				: parseMaxCost(maxCostFlag, "--max-cost");
	if (typeof maxCost !== "number") {
		return { kind: "error", message: maxCost.error };
	}
	const filter = values.filter?.trim();
	return {
		kind: "run",
		options: {
			filter: filter === "" ? undefined : filter,
			model,
			threshold,
			maxCostUsd: maxCost,
		},
	};
}

function parse(argv: readonly string[]) {
	return parseArgs({
		args: [...argv],
		allowPositionals: false,
		options: {
			filter: { type: "string" },
			model: { type: "string" },
			threshold: { type: "string" },
			"max-cost": { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
}

/** The slice of `runEvalite` (evalite/runner) that `pnpm eval` uses. */
export type RunEvalite = (opts: {
	mode: "run-once";
	outputPath: string;
	scoreThreshold: number;
	hideTable: boolean;
	disableServer: boolean;
}) => Promise<unknown>;

export interface RunIo {
	/** Mutated: the run's options go to Evalite's workers through it. */
	readonly env: Env;
	readonly stdout: { write(text: string): unknown };
	readonly stderr: { write(text: string): unknown };
	readonly runEvalite: RunEvalite;
	readonly loadCases?: () => readonly EvalCase[];
	readonly now?: () => Date;
	/** Parent of the run directory (default `.traces/eval`). */
	readonly traceRoot?: string;
}

/** The case IDs to show when a filter matches nothing. */
function filterHelp(cases: readonly EvalCase[]): string {
	const ids = cases.map((c) => c.id);
	const prefixes = [...new Set(ids.map((id) => id.split("-")[0]))];
	return `Scenario prefixes: ${prefixes.join(", ")}.\nCase IDs: ${ids.join(", ")}.`;
}

/** Runs `pnpm eval` and returns the exit code: 0 pass, 1 fail, 2 usage. */
export async function main(
	argv: readonly string[],
	io: RunIo,
): Promise<number> {
	const parsed = parseRunArgs(argv, io.env);
	if (parsed.kind === "help") {
		io.stdout.write(`${USAGE}\n`);
		return 0;
	}
	if (parsed.kind === "error") {
		io.stderr.write(`${parsed.message}\n\n${USAGE}\n`);
		return 2;
	}
	// US-09: say what to do before anything starts.
	if (!hasCredentials(io.env)) {
		io.stderr.write(`${MISSING_KEY_MESSAGE}\n`);
		return 1;
	}
	const { options } = parsed;

	// FR-34: a broken answer key stops the run before it spends anything.
	let cases: readonly EvalCase[];
	try {
		cases = (io.loadCases ?? loadCases)();
	} catch (error) {
		if (!(error instanceof FixtureError)) throw error;
		io.stderr.write(`The eval cases are invalid:\n${error.message}\n`);
		return 1;
	}
	const unmatched = unmatchedTerms(cases, options.filter);
	if (unmatched.length > 0) {
		io.stderr.write(
			`No case matches ${unmatched.map((t) => `"${t}"`).join(", ")}.\n${filterHelp(cases)}\n`,
		);
		return 2;
	}
	const selected = filterCases(cases, options.filter);

	const runDir = runDirFor((io.now ?? (() => new Date()))(), io.traceRoot);
	await mkdir(runDir, { recursive: true });
	io.env[EVAL_ENV.runDir] = runDir;
	io.env[EVAL_ENV.model] = options.model;
	io.env[EVAL_ENV.maxCost] = String(options.maxCostUsd);
	if (options.filter === undefined) delete io.env[EVAL_ENV.filter];
	else io.env[EVAL_ENV.filter] = options.filter;

	io.stderr.write(
		`Running ${selected.length} case${selected.length === 1 ? "" : "s"} on ${options.model} (spend limit $${options.maxCostUsd}). Traces: ${runDir}\n`,
	);
	const outputPath = join(runDir, "evalite.json");
	await io.runEvalite({
		mode: "run-once",
		outputPath,
		// report.ts decides pass or fail; Evalite's average can't (FR-36, FR-41).
		scoreThreshold: 0,
		// Our scorecard replaces Evalite's table, whose averages count N/A as 1.
		hideTable: true,
		disableServer: true,
	});

	let json: unknown;
	try {
		json = JSON.parse(await readFile(outputPath, "utf8"));
	} catch (error) {
		io.stderr.write(
			`Evalite wrote no results to ${outputPath}: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		return 1;
	}
	// The ledger is the billing record: it also counts trials the cap stopped
	// partway, and requests it couldn't price. No ledger means no request was
	// ever sent, so the trials' own costs are used.
	const ledger = existsSync(ledgerPath(runDir))
		? await readLedger(ledgerPath(runDir))
		: undefined;
	const report = buildReport(json, {
		model: options.model,
		threshold: options.threshold,
		...(ledger !== undefined
			? {
					ledgerSpendUsd: ledger.knownUsd,
					ledgerUnpricedRequests: ledger.unpricedRequests,
				}
			: {}),
	});
	const reportPath = join(runDir, "report.json");
	await writeFile(
		reportPath,
		`${JSON.stringify(report, null, "\t")}\n`,
		"utf8",
	);
	io.stdout.write(`\n${formatReport(report)}\n\nReport: ${reportPath}\n`);
	return exitCodeFor(report);
}
