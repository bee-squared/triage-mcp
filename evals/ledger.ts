import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// The spend guard. The PRD asks to abort above $5; the user capped evals at
// $0.10 (evals/env.ts, MAX_COST_CEILING_USD). Trials can run in several
// Vitest worker processes, so they can't share a counter in memory. Every
// Claude API request appends its cost to one JSON-lines file in the run
// directory, and every request checks the total first. Appending one short
// line is a single write, so concurrent writers don't interleave.
//
// A request's cost is only known after it returns, so a run can go over the
// limit by the requests in flight when it is crossed. With trials run one at
// a time (evalite.config.ts) that is one request, usually a cent or two.

export const LEDGER_FILE = "spend.jsonl";

export const ledgerPath = (runDir: string): string => join(runDir, LEDGER_FILE);

export interface LedgerEntry {
	readonly case_id: string;
	/** The model that served the request. */
	readonly model: string;
	/** `null` when the request couldn't be priced: the guard then stops. */
	readonly cost_usd: number | null;
}

/** Thrown instead of calling the API once the ledger reaches the limit. */
export class SpendLimitError extends Error {
	override readonly name = "SpendLimitError";

	constructor(
		readonly spentUsd: number,
		readonly limitUsd: number,
	) {
		super(
			Number.isFinite(spentUsd)
				? `Spend limit reached: $${spentUsd.toFixed(4)} spent of the $${limitUsd} limit, so this trial made no further API calls.`
				: `Spend limit reached: a request couldn't be priced, so the $${limitUsd} limit can't be checked and this trial made no further API calls.`,
		);
	}
}

/**
 * Total USD recorded so far; 0 when nothing has been recorded yet. An
 * unpriced request makes the total `Infinity`: a guard that can't count
 * must not let the run spend more.
 */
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
		total += typeof entry.cost_usd === "number" ? entry.cost_usd : Infinity;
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

/** Appends one request's cost. */
export async function recordSpend(
	path: string,
	entry: LedgerEntry,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await appendFile(path, `${JSON.stringify(entry)}\n`, "utf8");
}
