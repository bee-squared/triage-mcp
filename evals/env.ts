import { join } from "node:path";
import { DEFAULT_TRACE_DIR } from "../src/agent/trace.js";
import type { EvalCase } from "./schema.js";

// How `pnpm eval` talks to Evalite's workers. Evalite runs each `.eval.ts`
// file in a Vitest worker process, so the runner can't pass options as
// arguments. It sets these environment variables before Evalite starts, and
// the workers inherit them (technical plan, "Project code still needed").

export const EVAL_ENV = {
	/** Agent model for every trial (FR-42). Defaults to the CLI's default. */
	model: "EVAL_MODEL",
	/** Comma-separated case IDs or ID prefixes (`s1`, `s1-checkout-slow`). */
	filter: "EVAL_FILTER",
	/** Where this run's traces, spend ledger and reports go. */
	runDir: "EVAL_RUN_DIR",
	/** Spend guard in USD: no trial starts once the ledger reaches it. */
	maxCost: "EVAL_MAX_COST_USD",
} as const;

/** The PRD's spend guard (CI/CD section): abort above $5. */
export const DEFAULT_MAX_COST_USD = 5;

/** Parent of every run directory: `.traces/eval/<timestamp>/`. */
export const EVAL_TRACE_ROOT = join(DEFAULT_TRACE_DIR, "eval");

type Env = Record<string, string | undefined>;

/** A run directory named after the time it started, safe on every OS. */
export function runDirFor(date: Date, root: string = EVAL_TRACE_ROOT): string {
	return join(root, date.toISOString().replace(/[:.]/g, "-"));
}

/**
 * Gives a run its own directory unless the runner already chose one.
 * `evalite.config.ts` calls this, so `pnpm eval:ui` (plain `evalite watch`)
 * also gets a fresh ledger, and with it a spend guard, per session.
 */
export function ensureRunDir(env: Env, now: Date = new Date()): string {
	const existing = env[EVAL_ENV.runDir];
	if (existing !== undefined && existing.trim() !== "") return existing;
	const dir = runDirFor(now);
	env[EVAL_ENV.runDir] = dir;
	return dir;
}

/** The spend limit from the environment, or an error message. */
export function parseMaxCost(
	value: string | undefined,
): number | { readonly error: string } {
	if (value === undefined || value.trim() === "") return DEFAULT_MAX_COST_USD;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return {
			error: `${EVAL_ENV.maxCost} must be a positive number of US dollars, got "${value}".`,
		};
	}
	return parsed;
}

/** Splits a filter like `s1, s3-false-alarm` into its terms. */
export function filterTerms(filter: string | undefined): string[] {
	return (filter ?? "")
		.split(",")
		.map((term) => term.trim().toLowerCase())
		.filter((term) => term !== "");
}

/**
 * Whether a case ID matches a term: the whole ID, or a prefix that ends at a
 * hyphen, so `s1` selects S1's cases and `s1-checkout` selects
 * `s1-checkout-slow`, but `s1-check` selects nothing.
 */
export function matchesTerm(caseId: string, term: string): boolean {
	return caseId === term || caseId.startsWith(`${term}-`);
}

/** The cases a filter selects, in their original order. No terms: all. */
export function filterCases<T extends Pick<EvalCase, "id">>(
	cases: readonly T[],
	filter: string | undefined,
): T[] {
	const terms = filterTerms(filter);
	if (terms.length === 0) return [...cases];
	return cases.filter((c) => terms.some((term) => matchesTerm(c.id, term)));
}

/** Filter terms that select no case, so a typo is reported, not ignored. */
export function unmatchedTerms(
	cases: readonly Pick<EvalCase, "id">[],
	filter: string | undefined,
): string[] {
	return filterTerms(filter).filter(
		(term) => !cases.some((c) => matchesTerm(c.id, term)),
	);
}
