import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// The spend guard. The PRD asks to abort above $5; the user capped evals at
// $0.10 (evals/env.ts, MAX_COST_CEILING_USD). Trials can run in several
// Vitest worker processes, so they can't share a counter in memory. Every
// Claude API request appends its cost to one JSON-lines file in the run
// directory, and every request checks the total first. Appending one short
// line is a single write, so concurrent writers don't interleave.
//
// A request's cost is only known after it returns. So that no request starts
// while another one's cost is unknown, each request holds a lock file from
// before it starts until its cost is in the ledger (`acquireRequestSlot`).
// The lock is created atomically, so this holds across processes, and it
// covers the cases trial-local handling can't:
//
// - a trial that outlives Evalite's timeout: Vitest moves on to the next
//   trial while the old one's request is still running;
// - a failed ledger write: the lock is never released, so the rest of the
//   run makes no more requests.
//
// The limit is checked when a request starts, so a run can still go over it
// by that one request's cost, usually a cent or two.

export const LEDGER_FILE = "spend.jsonl";
export const REQUEST_LOCK_FILE = "request.lock";

export const ledgerPath = (runDir: string): string => join(runDir, LEDGER_FILE);

/** The lock that sits next to a ledger while a request is unaccounted for. */
export const requestLockPath = (path: string): string =>
	join(dirname(path), REQUEST_LOCK_FILE);

export interface LedgerEntry {
	readonly case_id: string;
	/** The model that served the request. */
	readonly model: string;
	/** `null` when the request couldn't be priced: the guard then stops. */
	readonly cost_usd: number | null;
}

/** Thrown instead of calling the API once the guard can't allow a request. */
export class SpendLimitError extends Error {
	override readonly name = "SpendLimitError";

	constructor(
		readonly spentUsd: number,
		readonly limitUsd: number,
		/** Set when another request's cost is still unrecorded. */
		readonly unaccountedLock?: string,
	) {
		super(
			unaccountedLock !== undefined
				? `Spend guard: another request's cost isn't in the ledger yet (it is still running after its trial timed out, or recording its cost failed; see ${unaccountedLock}), so the $${limitUsd} limit can't be checked and this trial made no further API calls.`
				: Number.isFinite(spentUsd)
					? `Spend limit reached: $${spentUsd.toFixed(4)} spent of the $${limitUsd} limit, so this trial made no further API calls.`
					: `Spend limit reached: a request couldn't be priced, so the $${limitUsd} limit can't be checked and this trial made no further API calls.`,
		);
	}
}

/** What the ledger holds: the priced total and the requests left unpriced. */
export interface LedgerTotals {
	readonly knownUsd: number;
	readonly unpricedRequests: number;
}

/** Reads the ledger; zeros when nothing has been recorded yet. */
export async function readLedger(path: string): Promise<LedgerTotals> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { knownUsd: 0, unpricedRequests: 0 };
		}
		throw error;
	}
	let knownUsd = 0;
	let unpricedRequests = 0;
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
		if (typeof entry.cost_usd === "number") knownUsd += entry.cost_usd;
		else unpricedRequests += 1;
	}
	return { knownUsd, unpricedRequests };
}

/**
 * Total USD recorded so far; 0 when nothing has been recorded yet. An
 * unpriced request makes the total `Infinity`: a guard that can't count
 * must not let the run spend more.
 */
export async function readSpend(path: string): Promise<number> {
	const { knownUsd, unpricedRequests } = await readLedger(path);
	return unpricedRequests > 0 ? Infinity : knownUsd;
}

/**
 * Throws {@link SpendLimitError} when the ledger has reached `limitUsd`, or
 * when another request's cost is still unrecorded.
 */
export async function assertUnderLimit(
	path: string,
	limitUsd: number,
): Promise<void> {
	const lock = requestLockPath(path);
	try {
		await readFile(lock);
		throw new SpendLimitError(Number.NaN, limitUsd, lock);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const spent = await readSpend(path);
	if (spent >= limitUsd) throw new SpendLimitError(spent, limitUsd);
}

/**
 * Claims the run's one request slot and checks the limit while holding it.
 * Throws {@link SpendLimitError} when another request holds the slot or the
 * limit is reached. On success, call `release` only once the request's cost
 * is in the ledger, or once the request failed without being billed.
 */
export async function acquireRequestSlot(
	path: string,
	limitUsd: number,
	caseId: string,
): Promise<{ release: () => Promise<void> }> {
	const lock = requestLockPath(path);
	await mkdir(dirname(lock), { recursive: true });
	try {
		await writeFile(
			lock,
			`${JSON.stringify({ case_id: caseId, started_at: new Date().toISOString() })}\n`,
			{ encoding: "utf8", flag: "wx" },
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			throw new SpendLimitError(Number.NaN, limitUsd, lock);
		}
		throw error;
	}
	const release = () => rm(lock, { force: true });
	try {
		const spent = await readSpend(path);
		if (spent >= limitUsd) throw new SpendLimitError(spent, limitUsd);
	} catch (error) {
		// Nothing was sent, so nothing is unaccounted for.
		await release();
		throw error;
	}
	return { release };
}

/** Appends one request's cost. */
export async function recordSpend(
	path: string,
	entry: LedgerEntry,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await appendFile(path, `${JSON.stringify(entry)}\n`, "utf8");
}
