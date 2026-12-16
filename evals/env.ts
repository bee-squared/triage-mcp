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

/**
 * The most an eval run may spend, in USD. The user set this on 2026-12-01
 * (DECISIONS.md): no paid eval runs before the final PR, and then at most
 * $0.10. It is a ceiling, not a default: `--max-cost` and
 * `EVAL_MAX_COST_USD` can lower it but never raise it. Raising it is a code
 * change that needs the user's explicit approval (technical plan, "Eval
 * spend cap and its revert").
 */
export const MAX_COST_CEILING_USD = 0.1;

/** The spend limit when none is given: the ceiling. */
export const DEFAULT_MAX_COST_USD = MAX_COST_CEILING_USD;

/** Parent of every run directory: `.traces/eval/<timestamp>/`. */
export const EVAL_TRACE_ROOT = join(DEFAULT_TRACE_DIR, "eval");

type Env = Record<string, string | undefined>;

/**
 * Loads `.env.local` and `.env` if they exist, as `pnpm triage` does. Both
 * `pnpm eval` (evals/main.ts) and `pnpm eval:ui` (evalite.config.ts) call
 * this before Evalite starts its workers, which inherit the environment.
 * loadEnvFile never overrides a variable that is already set, so the shell
 * wins over .env.local, which wins over .env.
 */
export function loadEnvFiles(
	files: readonly string[] = [".env.local", ".env"],
): void {
	for (const file of files) {
		try {
			process.loadEnvFile(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}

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

/**
 * The spend limit, or an error message. `source` names where the value came
 * from (`--max-cost`, `EVAL_MAX_COST_USD`) so the message says what to fix.
 */
export function parseMaxCost(
	value: string | undefined,
	source: string = EVAL_ENV.maxCost,
): number | { readonly error: string } {
	if (value === undefined || value.trim() === "") return DEFAULT_MAX_COST_USD;
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return {
			error: `${source} must be a positive number of US dollars, got "${value}".`,
		};
	}
	if (parsed > MAX_COST_CEILING_USD) {
		return {
			error: `${source} is $${parsed}, above the $${MAX_COST_CEILING_USD} eval spend cap. The cap is fixed in evals/env.ts (MAX_COST_CEILING_USD) and only the user can approve raising it. Use a lower value or leave it unset.`,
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
