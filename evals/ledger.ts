import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// The spend guard (PRD CI/CD section: "abort if the run's computed cost
// exceeds $5"). Trials run in several Vitest worker processes at once, so
// they can't share a counter in memory. Each trial appends its cost to one
// JSON-lines file in the run directory, and checks the total before it
// starts. Appending one short line is a single write, so concurrent trials
// don't interleave.
//
// The check happens before a trial, so trials already running when the limit
// is crossed still finish: the run can overshoot by up to `maxConcurrency`
// trials (about $0.50 at the plan's estimate).

export const LEDGER_FILE = "spend.jsonl";

export const ledgerPath = (runDir: string): string => join(runDir, LEDGER_FILE);

export interface LedgerEntry {
	readonly case_id: string;
	readonly run_id: string;
	/** `null` when the trace couldn't price a turn. Counted as 0. */
	readonly cost_usd: number | null;
}

/** Thrown instead of starting a trial once the ledger reaches the limit. */
export class SpendLimitError extends Error {
	override readonly name = "SpendLimitError";

	constructor(
		readonly spentUsd: number,
		readonly limitUsd: number,
	) {
		super(
			`Spend limit reached: $${spentUsd.toFixed(4)} spent of the $${limitUsd} limit, so this trial did not run. Raise --max-cost or EVAL_MAX_COST_USD to allow more.`,
		);
	}
}

/** Total USD recorded so far; 0 when nothing has been recorded yet. */
export async function readSpend(path: string): Promise<number> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw error;
	}
	let total = 0;
	for (const [i, line] of text.split("\n").entries()) {
		if (line.trim() === "") continue;
		let entry: Partial<LedgerEntry>;
		try {
			entry = JSON.parse(line) as Partial<LedgerEntry>;
		} catch {
			// Fail closed: a guard that can't read its ledger must not let
			// trials spend more.
			throw new Error(`${path} line ${i + 1} is not valid JSON.`);
		}
		total += typeof entry.cost_usd === "number" ? entry.cost_usd : 0;
	}
	return total;
}

/** Throws {@link SpendLimitError} when the ledger has reached `limitUsd`. */
export async function assertUnderLimit(
	path: string,
	limitUsd: number,
): Promise<void> {
	const spent = await readSpend(path);
	if (spent >= limitUsd) throw new SpendLimitError(spent, limitUsd);
}

/** Appends one trial's cost. */
export async function recordSpend(
	path: string,
	entry: LedgerEntry,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await appendFile(path, `${JSON.stringify(entry)}\n`, "utf8");
}
