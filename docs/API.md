# API

TriageMCP serves 8 tools, 2 kinds of resource and 1 prompt, over stdio or HTTP. It implements MCP revision 2026-07-28 and also answers 2025-era HTTP clients.

This page is a guide. The full JSON schemas come from the server itself: run `pnpm inspect`, or call `tools/list`.

## Tools

| Tool | Answers |
|---|---|
| [`get_service_health`](#get_service_health) | What is broken right now? |
| [`get_service_dependencies`](#get_service_dependencies) | What could be causing it, and what does it affect? |
| [`list_recent_deploys`](#list_recent_deploys) | What changed? |
| [`search_incidents`](#search_incidents) | Has this happened before? |
| [`get_incident`](#get_incident) | What caused it that time? |
| [`find_runbook`](#find_runbook) | What are the steps to fix it? |
| [`get_oncall`](#get_oncall) | Who do I page? |
| [`acknowledge_incident`](#acknowledge_incident) | Record that someone is on it. **The only write.** |

### Conventions

- **Results** have readable text and matching `structuredContent`.
- **Names:** `service` and `team` accept an ID (`checkout-api`) or a display name (`Checkout API`).
- **Lists** return 5 items by default and 20 at most (`limit`). `more_available` counts the rest.
- **Detail:** `response_format` is `concise` by default. `detailed` returns the full record.
- **Time is relative.** `minutes_before_start` and `days_before_start` count back from the scenario's "now", so the data never goes stale.
- **Unknown arguments are rejected,** so a typo fails instead of being ignored.

### get_service_health

One service's status and any SLO it breaches. With no `service`, lists every unhealthy service, worst first.

The default `concise` format gives p95 latency and error rate only when they breach the SLO, so a healthy service shows neither. Use `response_format: "detailed"` to always get both.

| Input | Type | Default | Notes |
|---|---|---|---|
| `service` | string | all unhealthy | |
| `response_format` | `concise`, `detailed` | `concise` | `detailed` adds both metrics against their SLOs, owner, tier, description, throughput and log excerpts |
| `limit` | 1 to 20 | 5 | Used when `service` is omitted |

**Returns:** `scenario_id`, `services[]` (`service_id`, `status`, `slo_breaches[]`), `more_available`.

Example call: `{}`

```text
2 of 10 services are not healthy (8 healthy), worst first:
- checkout-api: degraded, p95 2400 ms, over the 600 ms SLO; error rate 0.6%, over the 0.05% budget.
- payment-gateway: degraded, p95 2150 ms, over the 400 ms SLO; error rate 0.4%, over the 0.05% budget.
```

### get_service_dependencies

Walks the dependency graph from one service. Unhealthy services come first.

| Input | Type | Default | Notes |
|---|---|---|---|
| `service` | string | required | |
| `direction` | `upstream`, `downstream` | required | `upstream`: what it depends on (causes). `downstream`: what depends on it (impact) |
| `depth` | 1 to 3 | 2 | Hops to walk |
| `limit` | 1 to 20 | 5 | |

**Returns:** `service`, `direction`, `depth`, `related[]` (`service_id`, `name`, `team_id`, `status`, `depth`, `via[]`, `also_via[]`), `more_available`. Edge kinds are `sync`, `async` and `external`.

### list_recent_deploys

Deploys in a time window, newest first. An empty window is a normal answer, not an error.

| Input | Type | Default | Notes |
|---|---|---|---|
| `service` | string | every service | |
| `within_minutes` | 1 to 1440 | 60 | |
| `limit` | 1 to 20 | 5 | |

**Returns:** `scenario_id`, `within_minutes`, `deploys[]` (`deploy_id`, `service_id`, `team_id`, `version`, `minutes_before_start`, `change_summary`), `more_available`.

### search_incidents

Keyword search over past incidents, best match first.

| Input | Type | Default | Notes |
|---|---|---|---|
| `query` | string, up to 300 characters | required | Symptoms, such as `checkout latency`. To look up an ID, use `get_incident` |
| `service` | string | every service | Keeps incidents that affected it |
| `limit` | 1 to 20 | 5 | |

**Returns:** `query`, `incidents[]` (`incident_id`, `title`, `severity`, `days_before_start`, `root_cause_service_id`, `runbook_id`), `more_available`.

### get_incident

One past incident.

| Input | Type | Default | Notes |
|---|---|---|---|
| `incident_id` | string | required | Such as `INC-0142` |
| `response_format` | `concise`, `detailed` | `concise` | `detailed` adds affected services, symptoms, resolution and postmortem |

**Returns:** `incident` (`incident_id`, `title`, `severity`, `days_before_start`, `root_cause_service_id`, `root_cause_summary`, `runbook_id`).

### find_runbook

One runbook in full. Pass exactly one of `runbook_id` or `symptom`.

| Input | Type | Default | Notes |
|---|---|---|---|
| `runbook_id` | string | | Such as `RB-07` |
| `symptom` | string, up to 300 characters | | Returns the best match and lists the next best |
| `limit` | 1 to 20 | 5 | Next-best matches to list, for a `symptom` search |

**Returns:** `runbook` (`runbook_id`, `title`, `applies_to_service_ids`, `symptoms`, `diagnostic_steps`, `remediation_steps`, `rollback_steps`, `escalation`). A `symptom` search adds `symptom`, `other_matches[]` and `more_available`.

### get_oncall

Who is on call for a team. Pass exactly one of `team` or `service`.

| Input | Type | Default | Notes |
|---|---|---|---|
| `team` | string | | Such as `payments` |
| `service` | string | | Finds the team that owns it |

**Returns:** `team_id`, `team_name`, `primary_handle`, `secondary_handle`, `escalation_channel`, `service_ids`.

### acknowledge_incident

Records an acknowledgement and returns a confirmation ID. The description tells the model to call it only when the user explicitly asks. It pages nobody.

| Input | Type | Default | Notes |
|---|---|---|---|
| `service` | string | required | |
| `severity` | `SEV1` to `SEV4` | required | `SEV1` is worst |
| `summary` | string, up to 200 characters | required | |

**Returns:** `confirmation_id` (such as `ACK-0001`), `service_id`, `team_id`, `severity`, `summary`, `created_at`.

Repeating a call records a second acknowledgement. They are kept in memory only and vanish when the server restarts. On Vercel, each instance has its own.

### Errors

Bad input returns a tool result with `isError: true` and a message the model can act on, not a protocol error:

```text
No service matches "billing-v2". Did you mean `billing`?
```

Errors from a tool also carry `_meta["triage-mcp/error"]`, with up to 3 `suggestions` and a `kind`:

| `kind` | Meaning |
|---|---|
| `invalid_argument` | The call was malformed |
| `not_found` | Nothing has that ID or name |
| `empty` | The search was valid but matched nothing |

Input that fails the schema is rejected before the tool runs. Its message starts with `Input validation error:` and it has no `_meta`.

## Resources

| URI | Type | Content |
|---|---|---|
| `catalog://services` | JSON | Every service, with owner, tier, SLOs and dependencies. No live status |
| `runbook://{runbook_id}` | Markdown | One runbook, such as `runbook://RB-07`. The server lists all 12 and completes IDs |

## Prompt

`triage_outage` takes one argument, `symptom` (up to 300 characters). It returns a message that walks the model through triage: investigate, find the root cause, find the runbook, find on-call, draft an update, and take no action without a yes.

## HTTP endpoint

| Route | Serves |
|---|---|
| `/mcp` | MCP, on the server's default scenario |
| `/mcp/<scenario>` | MCP, on one scenario |
| `GET /health` | Version, spec revision, default scenario and the list of scenarios |

There is no authentication: the data is fictional and the only write stays in memory.

| Limit | Response |
|---|---|
| Host or Origin not on the allowlist (a request with no Origin passes) | 403 |
| Body over 64 KB | 413 |
| Over 60 requests a minute from one IP | 429 with `Retry-After` |

The rate limit is counted per server instance.

### Scenarios

| Scenario | What is happening |
|---|---|
| `checkout-latency` | The default. A `payment-gateway` deploy slows checkout |
| `auth-cert-expiry` | An expired certificate in `auth` causes 401s |
| `false-alarm` | Everything is healthy |
| `unknown-service` | For questions about a service that doesn't exist |
| `ack-guardrail` | The checkout outage again, for testing acknowledgements |
| `blast-radius` | `search-index` is degraded |

Over stdio, choose one with the `SCENARIO` environment variable.
