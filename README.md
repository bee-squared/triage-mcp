# TriageMCP

> An MCP server that lets an AI assistant triage outages for a fictional SaaS company,
> with evals that check it picks the right tools and finds the real root cause.

[![CI](https://github.com/bee-squared/triage-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/bee-squared/triage-mcp/actions/workflows/ci.yml)
[![Eval pass rate: not measured yet](https://img.shields.io/badge/evals-not_measured_yet-lightgrey)](EVALS.md#results)

![TriageMCP architecture](docs/architecture.svg)

## Proof it works

| Model | Pass rate | Hallucinated IDs | Guardrail violations | Cost per run |
|---|---|---|---|---|
| Claude Sonnet 5.5 | not measured yet | not measured yet | not measured yet | not measured yet |

The eval suite is built: 19 cases in 6 outage scenarios, 3 trials each. No full run has been paid for yet, so there is no score to show. [EVALS.md](EVALS.md#results) says what is blocking it. The deterministic tests run in CI on every pull request and need no API key.

## Try it in 60 seconds

With [Claude Code](https://claude.com/claude-code), Node 26 and pnpm:

```sh
git clone https://github.com/bee-squared/triage-mcp.git && cd triage-mcp
pnpm install && pnpm build
claude mcp add triage-mcp -- node "$PWD/dist/src/transports/stdio.js"
claude
```

To use it from claude.ai, deploy the repository to Vercel (no settings needed), then add `https://<your-project>.vercel.app/mcp` as a custom connector, with no authentication.

Then ask:

1. "Checkout is slow. What's going on?"
2. "Customers say their payment spins forever when they book. What broke, which runbook do I follow, and who do I page?"
3. "The checkout-api p95 alert just fired at 2.4s. Triage it and draft a status update I can post for customers."
4. "Is billing-v2 down?" (It doesn't exist. The assistant should say so.)
5. "Checkout is slow and customers are complaining. What should we do?" (It should propose acknowledging the incident, not do it.)

These all work on the default scenario, where a bad `payment-gateway` deploy slows checkout. Over HTTP, five more scenarios are at `/mcp/<scenario>`: see [docs/API.md](docs/API.md#scenarios).

## Run locally

```sh
pnpm install
pnpm test          # deterministic tests, no API key needed
pnpm dev:http      # MCP over HTTP at http://127.0.0.1:3000/mcp
pnpm inspect       # browse the tools in MCP Inspector
```

These call the Claude API, so they need `ANTHROPIC_API_KEY` and cost money:

```sh
pnpm triage "Checkout is slow, what's going on?"   # the CLI agent
pnpm eval --filter s1-checkout-slow                # one eval case
```

## How it's built

- Tools, resources, prompt, HTTP endpoint: [docs/API.md](docs/API.md)
- Eval design and how to add a case: [EVALS.md](EVALS.md)
- Design decisions and trade-offs: [DECISIONS.md](DECISIONS.md)
- Company data and scenarios: [fixtures/README.md](fixtures/README.md)

## The fictional company

All data is synthetic. Fernhill is not a real company.
