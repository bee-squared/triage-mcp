import Anthropic from "@anthropic-ai/sdk";
import { evalite } from "evalite";
import type { CreateMessage } from "../src/agent/loop.js";
import { DEFAULT_MODEL, isAgentModel } from "../src/agent/pricing.js";
import { hasCredentials, MISSING_KEY_MESSAGE } from "../src/cli/triage-cli.js";
import { SCENARIO_IDS } from "../src/domain/schemas.js";
import { loadCases } from "./cases.js";
import { EVAL_ENV, filterCases, parseMaxCost } from "./env.js";
import { ledgerPath } from "./ledger.js";
import { type AnswerKey, type EvalCase, scenarioNumber } from "./schema.js";
import {
	EVALITE_SCORERS,
	evaliteJudge,
	runTrial,
	type TrialInput,
	type TrialOutput,
	toDataPoint,
	trialColumns,
} from "./task.js";

// The eval suite as Evalite sees it: one eval per scenario, each case run
// `trialCount` times (3, from evalite.config.ts). `pnpm eval` sets the
// options below through environment variables (evals/env.ts) and reads the
// results back in evals/report.ts, which decides pass or fail.

const env = process.env;

const model = env[EVAL_ENV.model] ?? DEFAULT_MODEL;
if (!isAgentModel(model)) {
	throw new Error(
		`${EVAL_ENV.model}="${model}" is not a model the evals accept.`,
	);
}
const maxCostUsd = parseMaxCost(env[EVAL_ENV.maxCost]);
if (typeof maxCostUsd !== "number") throw new Error(maxCostUsd.error);
const runDir = env[EVAL_ENV.runDir];
if (runDir === undefined || runDir === "") {
	// evalite.config.ts sets it; reaching this means the config didn't load.
	throw new Error(`${EVAL_ENV.runDir} is not set. Run evals with pnpm eval.`);
}

// US-09: one clear message, not every trial failing with an API error.
if (!hasCredentials(env)) throw new Error(MISSING_KEY_MESSAGE);

const client = new Anthropic();
const createMessage: CreateMessage = (params) =>
	client.beta.messages.create(params);

const cases = filterCases(loadCases(), env[EVAL_ENV.filter]);
const byId = new Map(cases.map((c) => [c.id, c]));

function caseById(id: string): EvalCase {
	const found = byId.get(id);
	if (!found) throw new Error(`No eval case "${id}".`);
	return found;
}

const ledger = { path: ledgerPath(runDir), maxCostUsd };
// The judge (FR-38) always runs on its pinned model, whatever --model says.
const judge = evaliteJudge({ createMessage, ledger });

for (const scenario of SCENARIO_IDS) {
	const data = cases.filter((c) => c.scenario_id === scenario).map(toDataPoint);
	if (data.length === 0) continue;

	evalite<TrialInput, TrialOutput, AnswerKey>(
		`S${scenarioNumber(scenario)} ${scenario}`,
		{
			data,
			task: (input) =>
				runTrial(caseById(input.id), {
					createMessage,
					model,
					runDir,
					ledger,
				}),
			scorers: [...EVALITE_SCORERS, judge],
			columns: ({ output, scores }) => trialColumns(output, scores),
		},
	);
}
