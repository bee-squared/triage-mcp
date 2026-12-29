import { defineConfig } from "vitest/config";

// Vitest settings for `pnpm test` and `pnpm test:coverage`. Evalite starts
// Vitest with `config: false`, so `pnpm eval` never reads this file.

/** Coverage the CI gate requires (PRD maintainability NFR, plan PR 18a). */
const FLOOR = { lines: 90, statements: 90, functions: 90 } as const;

export default defineConfig({
	test: {
		coverage: {
			provider: "v8",
			// Listing the source folders also reports files no test loads,
			// at 0%, instead of leaving them out of the total.
			include: ["src/**/*.ts", "evals/**/*.ts", "scripts/**/*.ts"],
			exclude: [
				// Entry points only parse argv or env and call tested code;
				// their own tests run them as child processes, which v8 coverage
				// in this process can't see.
				"src/index.ts",
				"src/transports/{stdio,http}.ts",
				"src/cli/triage.ts",
				"scripts/{smoke,mcp-smoke}.ts",
				"evals/{main,summary-main}.ts",
				// Evalite runs these, not Vitest; they cost money.
				"evals/**/*.eval.ts",
			],
			reporter: ["text-summary", "text", "json-summary"],
			thresholds: {
				...FLOOR,
				// Branches sit near 89% overall; gate them a little lower so a
				// new defensive `??` doesn't fail CI on its own.
				branches: 85,
				// The NFR names the domain and tool layers: hold each to the
				// floor on its own, so the rest of the code can't average a
				// gap away.
				"src/domain/**": { ...FLOOR },
				"src/tools/**": { ...FLOOR },
			},
		},
	},
});
