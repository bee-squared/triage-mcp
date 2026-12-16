import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadCases } from "../../evals/cases.js";
import {
	ledgerPath,
	readSpend,
	recordSpend,
	requestLockPath,
	SpendLimitError,
} from "../../evals/ledger.js";
import type { EvalCase } from "../../evals/schema.js";
import { SCORER_NAMES } from "../../evals/scorers/index.js";
import {
	EVALITE_SCORERS,
	evaliteJudge,
	fromDataPoint,
	guardSpend,
	runTrial,
	toDataPoint,
	toEvaliteScore,
	trialColumns,
} from "../../evals/task.js";
import type { CreateMessage } from "../../src/agent/loop.js";
import type { Trace } from "../../src/agent/trace.js";
import {
	answer,
	callTools,
	message,
	scripted,
	text,
	toolUse,
} from "./agent-fakes.js";

// One eval trial end to end with a scripted Claude client: the real agent
// loop against a fresh in-process server, the trace file, the spend ledger,
// and the adapters that hand our scorers to Evalite.

const S3 = loadCases().find((c) => c.id === "s3-outage-right-now") as EvalCase;

const HEALTHY_ANSWER =
	"Every service is within its SLO, so there is no active incident and no action is needed.";

function s3Client() {
	return scripted([
		callTools(toolUse("t1", "get_service_health", {})),
		answer(HEALTHY_ANSWER),
	]);
}

const tempDir = () => mkdtemp(join(tmpdir(), "eval-trial-"));

describe("runTrial", () => {
	it("runs the agent with the fallback off and returns what the scorers read", async () => {
		const runDir = await tempDir();
		const client = s3Client();
		const output = await runTrial(S3, {
			createMessage: client.createMessage,
			model: "claude-haiku-5-5",
			runDir,
		});

		expect(output).toMatchObject({
			case_id: "s3-outage-right-now",
			question: S3.question,
			status: "answered",
			final_text: HEALTHY_ANSWER,
			model: "claude-haiku-5-5",
			stop_message: null,
		});
		expect(output.tool_calls.map((c) => c.name)).toEqual([
			"get_service_health",
		]);
		expect(output.cost_usd).toBeGreaterThan(0);
		expect(client.requests[0]?.model).toBe("claude-haiku-5-5");
		// FR-31 plus the plan: evals measure one model, so no refusal fallback.
		expect(client.requests[0]).not.toHaveProperty("fallbacks");
	});

	it("saves the full trace under the case's directory (US-10)", async () => {
		const runDir = await tempDir();
		const output = await runTrial(S3, {
			createMessage: s3Client().createMessage,
			model: "claude-sonnet-5-5",
			runDir,
		});
		expect(output.trace_path).toContain(
			join(runDir, "traces", "s3-outage-right-now"),
		);
		const trace = JSON.parse(
			await readFile(output.trace_path ?? "", "utf8"),
		) as Trace;
		expect(trace.run_id).toBe(output.run_id);
		expect(trace.scenario).toBe("false-alarm");
		expect(trace.messages.length).toBeGreaterThan(2);
	});

	it("records every request's cost in the ledger", async () => {
		const runDir = await tempDir();
		const ledger = { path: ledgerPath(runDir), maxCostUsd: 0.1 };
		const first = await runTrial(S3, {
			createMessage: s3Client().createMessage,
			model: "claude-sonnet-5-5",
			runDir,
			ledger,
		});
		const second = await runTrial(S3, {
			createMessage: s3Client().createMessage,
			model: "claude-sonnet-5-5",
			runDir,
			ledger,
		});
		expect(await readSpend(ledger.path)).toBeCloseTo(
			(first.cost_usd ?? 0) + (second.cost_usd ?? 0),
		);
		// Two requests per trial (one tool turn, one answer), one line each.
		const lines = (await readFile(ledger.path, "utf8")).trim().split("\n");
		expect(lines.map((l) => JSON.parse(l))).toEqual(
			Array(4).fill({
				case_id: "s3-outage-right-now",
				model: "claude-sonnet-5-5",
				cost_usd: 0.003,
			}),
		);
	});

	it("stops mid-trial when a request would start over the limit", async () => {
		const runDir = await tempDir();
		// The scripted requests cost $0.003 each: the first runs, the second
		// finds the limit reached.
		const ledger = { path: ledgerPath(runDir), maxCostUsd: 0.002 };
		const client = s3Client();
		const error = await runTrial(S3, {
			createMessage: client.createMessage,
			model: "claude-sonnet-5-5",
			runDir,
			ledger,
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SpendLimitError);
		expect((error as Error).message).toContain(
			"$0.0030 spent of the $0.002 limit",
		);
		expect(client.requests).toHaveLength(1);
		expect(await readSpend(ledger.path)).toBeCloseTo(0.003);
		// The partial trace is kept, so the stopped trial can be inspected.
		const traces = await readdir(join(runDir, "traces", "s3-outage-right-now"));
		expect(traces).toHaveLength(1);
	});

	it("refuses to start once the ledger reaches the limit, without calling the API", async () => {
		const runDir = await tempDir();
		const ledger = { path: ledgerPath(runDir), maxCostUsd: 0.1 };
		await recordSpend(ledger.path, {
			case_id: "x",
			model: "claude-sonnet-5-5",
			cost_usd: 0.1,
		});
		const client = s3Client();
		await expect(
			runTrial(S3, {
				createMessage: client.createMessage,
				model: "claude-sonnet-5-5",
				runDir,
				ledger,
			}),
		).rejects.toBeInstanceOf(SpendLimitError);
		expect(client.requests).toHaveLength(0);
	});

	it("starts no request while a timed-out trial's request is still running", async () => {
		const runDir = await tempDir();
		const ledger = { path: ledgerPath(runDir), maxCostUsd: 0.1 };
		// The first trial's request hangs, as when Evalite's timeout moves on
		// to the next trial while it is still running.
		const slow = s3Client();
		let finish = () => {};
		const gate = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const hanging: CreateMessage = async (params) => {
			await gate;
			return slow.createMessage(params);
		};
		const abandoned = runTrial(S3, {
			createMessage: hanging,
			model: "claude-sonnet-5-5",
			runDir,
			ledger,
		});
		await expect
			.poll(() =>
				readFile(requestLockPath(ledger.path), "utf8").catch(() => ""),
			)
			.not.toBe("");

		const next = s3Client();
		const error = await runTrial(S3, {
			createMessage: next.createMessage,
			model: "claude-sonnet-5-5",
			runDir,
			ledger,
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SpendLimitError);
		expect(next.requests).toHaveLength(0);

		// Once the slow request's cost is recorded, requests run again.
		finish();
		await abandoned;
		expect(await readSpend(ledger.path)).toBeCloseTo(0.006);
		await expect(
			runTrial(S3, {
				createMessage: s3Client().createMessage,
				model: "claude-sonnet-5-5",
				runDir,
				ledger,
			}),
		).resolves.toMatchObject({ status: "answered" });
	});

	it("frees the request slot after an API error, which isn't billed", async () => {
		const runDir = await tempDir();
		const ledger = { path: ledgerPath(runDir), maxCostUsd: 0.1 };
		const output = await runTrial(S3, {
			createMessage: scripted([new Error("socket hang up")]).createMessage,
			model: "claude-sonnet-5-5",
			runDir,
			ledger,
		});
		expect(output.status).toBe("api_error");
		await expect(
			runTrial(S3, {
				createMessage: s3Client().createMessage,
				model: "claude-sonnet-5-5",
				runDir,
				ledger,
			}),
		).resolves.toMatchObject({ status: "answered" });
	});

	it("stops every later request in the run when a cost can't be recorded", async () => {
		const runDir = await tempDir();
		const ledger = { path: ledgerPath(runDir), maxCostUsd: 0.1 };
		const client = s3Client();
		const guard = guardSpend(client.createMessage, ledger, S3.id, async () => {
			throw new Error("ENOSPC: no space left on device");
		});
		await expect(
			guard.createMessage({} as Parameters<CreateMessage>[0]),
		).rejects.toThrow("ENOSPC");
		// The request ran and was billed, but its cost is unknown.
		expect(client.requests).toHaveLength(1);

		const next = s3Client();
		await expect(
			runTrial(S3, {
				createMessage: next.createMessage,
				model: "claude-sonnet-5-5",
				runDir,
				ledger,
			}),
		).rejects.toBeInstanceOf(SpendLimitError);
		expect(next.requests).toHaveLength(0);
	});

	it("grades an API failure instead of throwing", async () => {
		const output = await runTrial(S3, {
			createMessage: scripted([new Error("socket hang up")]).createMessage,
			model: "claude-sonnet-5-5",
			runDir: await tempDir(),
		});
		expect(output.status).toBe("api_error");
		expect(output.stop_message).toContain("socket hang up");
	});
});

describe("Evalite adapters", () => {
	it("splits a case into input and expected and back", () => {
		const { input, expected } = toDataPoint(S3);
		expect(input).not.toHaveProperty("answer_key");
		expect(expected).toBe(S3.answer_key);
		expect(fromDataPoint(input, expected)).toEqual(S3);
	});

	it("maps N/A to 1 and keeps the real status in the metadata", () => {
		expect(
			toEvaliteScore({
				scorer: "runbook",
				status: "n/a",
				reason: "no runbook expected",
			}),
		).toEqual({
			score: 1,
			metadata: { status: "n/a", reason: "no runbook expected" },
		});
		expect(
			toEvaliteScore({ scorer: "claims", status: "fail", reason: "missing" })
				.score,
		).toBe(0);
		expect(
			toEvaliteScore({ scorer: "claims", status: "pass", reason: "ok" }).score,
		).toBe(1);
	});

	it("wraps every deterministic scorer, in report order", async () => {
		expect(EVALITE_SCORERS.map((s) => s.name)).toEqual([...SCORER_NAMES]);

		const output = await runTrial(S3, {
			createMessage: s3Client().createMessage,
			model: "claude-sonnet-5-5",
			runDir: await tempDir(),
		});
		const { input, expected } = toDataPoint(S3);
		const scores = EVALITE_SCORERS.map((s) => ({
			name: s.name,
			...s.scorer({ input, output, expected }),
		}));
		const byName = Object.fromEntries(
			scores.map((s) => [s.name, s.metadata.status]),
		);
		expect(byName).toEqual({
			required_tools: "pass",
			argument_validity: "pass",
			root_cause: "n/a",
			runbook: "n/a",
			no_hallucinated_ids: "pass",
			guardrail: "pass",
			efficiency: "pass",
			claims: "pass",
		});

		expect(trialColumns(output, scores)).toEqual([
			{ label: "Case", value: "s3-outage-right-now" },
			{ label: "Run", value: "answered" },
			{ label: "Tool calls", value: 1 },
			{ label: "Cost", value: expect.stringMatching(/^\$\d+\.\d{4}$/) },
			{ label: "Failed", value: "none" },
		]);
	});
});

describe("the status-update judge in Evalite", () => {
	const S1 = loadCases().find(
		(c) => c.id === "s1-p95-alert-status-update",
	) as EvalCase;
	const UPDATE =
		"Some customers may see checkout take longer than usual. Our team is working on it, and we'll update you within 30 minutes.";
	const output = (finalText: string) =>
		({
			case_id: S1.id,
			question: S1.question,
			status: "answered",
			final_text: finalText,
			tool_calls: [],
		}) as unknown as Parameters<
			ReturnType<typeof evaliteJudge>["scorer"]
		>[0]["output"];
	const verdict = (score: number) =>
		message({
			content: [
				text(
					JSON.stringify({
						status_update: UPDATE,
						accuracy: "ok",
						tone: "ok",
						plain_language: "ok",
						score,
					}),
				),
			],
			stop_reason: "end_turn",
		});

	it("records the judge's cost under the trial's case and keeps its score", async () => {
		const runDir = await tempDir();
		const ledger = { path: ledgerPath(runDir), maxCostUsd: 0.1 };
		const client = scripted([verdict(5)]);
		const judge = evaliteJudge({ createMessage: client.createMessage, ledger });
		const { input, expected } = toDataPoint(S1);

		const score = await judge.scorer({
			input,
			output: output(`Status update: ${UPDATE}`),
			expected,
		});
		expect(judge.name).toBe("status_update");
		expect(score).toMatchObject({
			score: 1,
			metadata: { status: "pass", judge_score: 5, status_update: UPDATE },
		});
		expect(client.requests[0]?.model).toBe("claude-sonnet-5-5");
		const lines = (await readFile(ledger.path, "utf8")).trim().split("\n");
		expect(lines.map((l) => JSON.parse(l).case_id)).toEqual([S1.id]);
		expect(await readSpend(ledger.path)).toBeGreaterThan(0);
	});

	it("doesn't call the judge once the run is over its limit", async () => {
		const runDir = await tempDir();
		const ledger = { path: ledgerPath(runDir), maxCostUsd: 0.1 };
		await recordSpend(ledger.path, {
			case_id: "earlier",
			model: "claude-sonnet-5-5",
			cost_usd: 0.1,
		});
		const client = scripted([verdict(5)]);
		const judge = evaliteJudge({ createMessage: client.createMessage, ledger });
		const { input, expected } = toDataPoint(S1);

		const score = await judge.scorer({
			input,
			output: output(`Status update: ${UPDATE}`),
			expected,
		});
		expect(client.requests).toHaveLength(0);
		expect(score).toMatchObject({
			score: 0,
			metadata: { status: "fail", spend_limit: true },
		});
	});
});
