# MCP v2: Technical Design & Implementation Plan

Status: approved design, not yet implemented. Supersedes the ad-hoc MCP catalog/`switch` dispatcher in `services/foundation-erp/src/api/mcp`.

## 1. Current state

| Piece | Location | Gap |
|---|---|---|
| Function catalog (~129 entries, 7 domains, risk level and governance tag) | `services/foundation-erp/src/api/mcp/catalog.ts` | Few entries have an `inputSchema`. No read/write flag, no output schema. |
| `GET /functions`, `POST /invoke` | `services/foundation-erp/src/api/mcp/mcp.routes.ts` | One large `switch`, so catalog and dispatcher can drift. No authority check or dry-run. Read functions missing for most entities. |
| Generic read API `GET /query/:table` (~90 whitelisted tables) | `services/foundation-erp/src/api/query.routes.ts` | Paging only. No filtering or name search. |
| Hypermedia `links` with `mcpFunction` and `governance.{riskLevel, requiredTier}` | `services/foundation-erp/src/api/hypermedia/*.routes.ts` | State-valid next steps exist, but the required tier is static and never compared to the caller. |
| Authority engine: `/authority/check`, `/eligible-approvers` | `services/authority-engine` | Not wired into next-step discovery. |
| Governance engine: `/governance/evaluate` (EXECUTE / REQUEST_APPROVAL / REJECT) | `services/governance-engine` | Not wired into discovery. |
| Navigator `nextSteps`, `rank`, `actions`, and approvals | `services/navigator-ai/src/services/navigatorService.ts` | Approval APIs and persistence exist, but MCP proposals are not integrated. Approval resolution currently replays Navigator actions, not exact MCP tool calls. |

The hypermedia links already map each next step to an MCP function and a governance tier. This design promotes them into the MCP contract and adds authority-aware evaluation.

## 2. Principles

1. **One source of truth.** Each function is a single registry entry (schema, handler, read/write flag, risk, governance tag). Catalog and dispatcher are generated from it.
2. **The model proposes, the server decides.** Every call runs the same authority and governance gates regardless of caller.
3. **Reads are free, writes are gated.** The model may loop over reads. Low-risk writes may execute only when policy allows; every write requiring human confirmation uses the Navigator approval workflow.
4. **Names in, IDs out.** Only `find_*` read tools resolve names. Write tools take IDs only.
5. **Standard protocol.** Add stateless Streamable HTTP MCP (`initialize`, `tools/list`, `tools/call`) alongside the existing REST surface. The endpoint returns JSON responses; it does not create sessions or SSE streams.

## 3. Architecture

```
AI layer (later) ──tools/list, tools/call──► MCP Gateway (foundation-erp /api/v1/mcp)
 (Ollama/OpenAI loop)                         ├─ Registry (schemas, handlers, flags)
                                              ├─ Read tools (get/list/find/describe)
                                              ├─ Next-steps resolver ─► PGE links + state guards
                                              │                      ─► Authority engine (tier/eligibility)
                                              │                      ─► Governance engine (mode)
                                              ├─ Write tools ─► gate (authority + governance)
                                              │                  ├─ direct low-risk execution ─► domain service
                                              │                  └─ Navigator approval request
                                              │                         └─ approved proposal callback ─► MCP executor
                                              └─ Audit: event log + governance_decision_log
```

Location decisions: the gateway and all MCP tool execution stay in foundation-erp. Navigator owns approval records, approver workflow, and approval resolution; it does not execute MCP tools. Approved MCP proposals are handed back to the foundation-erp executor through an authenticated, retryable, idempotent internal integration. The integration hub remains a thin catalog proxy.

## 4. Registry contract

```ts
interface McpTool {
  name: string;                 // h2r_create_assignment
  domain: Domain; entity: string; action: string;
  kind: "read" | "write";
  description: string;          // model-facing; states preconditions
  inputSchema: JsonSchema;      // generated from zod
  outputSchema?: JsonSchema;
  riskLevel: "Low" | "Medium" | "High";
  governanceTag: string;
  stateGuard?: { from: string[]; to?: string };
  handler(input, ctx): Promise<unknown>;
}
```

- Schemas are zod, converted with `zod-to-json-schema`. `registry.get(name).handler` replaces the `switch`.
- `x-lookup` hints point at a real read tool, e.g. `x-lookup: "h2r_find_employee"`.
- Drift test: every catalog entry has a handler and schema, and every hypermedia `mcpFunction` exists in the registry.

## 5. Read tools

Phase 1 covers **every whitelisted table in every domain**, including H2R positions, assignments, credentials and authority rules (not only employee name lookup). Per entity, across o2c, p2p, r2r, h2r, inv, bom, proj, tax (derived from the `query.routes.ts` table map plus per-entity config):

| Tool | Purpose |
|---|---|
| `<domain>_get_<entity>(id)` | Entity with current state and key children (e.g. lines). |
| `<domain>_list_<entity>(filters, state?, limit, cursor)` | Filterable, paged. Filters are whitelisted columns. |
| `<domain>_find_<entity>(text)` | Name/title search returning `{id, label, state, score}`. Returns candidates on ambiguity; never guesses. |
| `<domain>_describe_<entity>()` | State model, allowed actions, required fields. |

Cross-cutting: `erp_list_tables`, `erp_get_history(entity, id)`, `erp_get_approvals(entity?, id?)`, `authority_get_profile(employeeId)`, `authority_list_eligible_approvers(domain, tier)`, `gov_get_parameters`.

Rules: read-only parameterised SQL with whitelisted columns; limit capped at 100; lean projections (`fields=` for more); domain-level visibility initially (finer rules later); secrets/PII excluded.

### 5.1 Where the whitelist lives: the read-model registry

The whitelist is stored **in code, in one module**: `services/foundation-erp/src/api/mcp/readModel.ts`. It is not stored in the database or in a config file, so every change is code-reviewed, versioned and covered by tests.

- **Replaces** the `tablePrimaryKeys` constant in `query.routes.ts`. `GET /query/*` and the MCP read generators both import from the registry, so there is a single whitelist and it cannot drift.
- **One entry per table**, richer than today's table-to-primary-key map:

```ts
{ table: "h2r_position", primaryKey: "position_id", domain: "h2r", entity: "Position",
  labelColumns: ["title"],                 // used by find_* and list summaries
  searchColumns: ["title", "department"],  // find_* text search
  stateColumn: undefined,                  // enables list(state=...) where the table has one
  filterColumns: ["department", "authority_domain"],
  excludeColumns: [],                      // PII/secrets never projected
  mcp: true }                              // false = stays in /query but gets no MCP read tools
```

- **Validated at startup** against the real schema (`PRAGMA table_info`): every listed table and column must exist, otherwise the service fails to start.
- **Coverage tests:**
  - every whitelisted table with `mcp: true` has get/list/find/describe tools;
  - every table in the database is either listed or explicitly named in an `intentionallyExcluded` list, so a new migration cannot silently expose or hide data.
- **Column safety:** list filters and `fields=` are checked against `filterColumns` and the schema, and values are bound as parameters. Raw column names from the model are never interpolated into SQL.
- **Other services:** authority-engine and governance-engine keep their own `/query` whitelists in their own databases. The gateway reads them through their HTTP APIs (`authority_*` and `gov_*` tools), not by sharing the registry.
- **Changing it:** add or edit an entry in `readModel.ts`; the tools appear in `tools/list` automatically.

### 5.2 Verified implementation status

The current source still has the legacy catalog and `switch` dispatcher. There is no `readModel.ts`, generated read-tool registry, MCP JSON-RPC endpoint, or MCP-specific test file in the foundation-erp test directory. Treat Phases 0-5 below as implementation work, not completed features. Existing Navigator approval storage and routes are reusable foundations, but they currently store and execute Navigator actions; they do not preserve or execute immutable MCP tool proposals.

## 6. Next-steps tools

`erp_get_next_steps(entityType, entityId)` returns:

```json
{
  "entity": {"type": "Requisition", "id": "...", "state": "Submitted"},
  "actor": {"id": "...", "tier": 2, "domain": "P2P"},
  "steps": [
    {"tool": "p2p_approve_requisition", "kind": "write", "risk": "Medium",
     "availability": "AVAILABLE | NEEDS_APPROVAL | BLOCKED_AUTHORITY | BLOCKED_STATE",
     "governanceMode": "EXECUTE | REQUEST_APPROVAL | REJECT",
     "requiredTier": 2, "actorTier": 2,
     "reasons": ["..."], "eligibleApprovers": ["emp_..."],
     "inputHints": {"requisitionId": "..."}}
  ]
}
```

Pipeline per candidate tool:
1. **State guard** from the registry `stateGuard`, cross-checked with PGE transition links. Mismatch gives `BLOCKED_STATE` with a reason (blocked steps stay in the response so the model can explain).
2. **Authority**: `/authority/check` with the real actor, action, domain and context (amount, risk). The static hypermedia `requiredTier` is only a fallback.
3. **Governance**: `/governance/evaluate`. EXECUTE gives `AVAILABLE`; REQUEST_APPROVAL gives `NEEDS_APPROVAL` plus `eligibleApprovers`; REJECT gives `BLOCKED_AUTHORITY`.
4. **Input hints**: pre-fill IDs from the entity; for child-creating actions return required fields from the schema. `eligibleApprovers` is advisory discovery data; Navigator must independently validate and assign approvers when a request is created.

Also: `erp_get_available_creates(domain)` (creatable entities and prerequisites, replacing `nextStepPlaybook`) and `erp_get_my_work()` (pending approvals the actor can resolve).

Ranking: the MCP layer returns facts; ranking belongs to the new AI layer.

## 7. Write path and invoke loop

Loop (in the AI layer): `model -> tool_call -> POST /invoke (or tools/call) -> result -> model`, max ~8 steps per turn.

Inside `/invoke` and `tools/call` for writes:
1. Validate input against the zod schema (400 with `fieldErrors` the model can use to retry).
2. Check the state guard.
3. Run authority and governance.
4. If policy allows a low-risk `EXECUTE` without human confirmation, run the registered handler. Any write requiring human confirmation—including governance `REQUEST_APPROVAL` and risk-policy confirmation—creates a Navigator approval request and returns `PROPOSED` with its `approvalRequestId`. There is no separate `confirmToken` flow.
5. `REJECT` returns the authority/governance reasons. An approval does not itself execute a tool inside Navigator.
6. On approval, Navigator hands the immutable proposal to an authenticated foundation-erp executor. Foundation re-validates the schema, state, authority, and governance, then executes the exact approved tool/input at most once using the proposal idempotency key.
7. Audit the request, approver decision, execution outcome, requester, and approver (`governance_decision_log`, Navigator events, and a domain event with `viaMcp: true`).

Additions: `dryRun` (gates only, returns preview) and `idempotencyKey` (safe retries). Errors are structured: `{code, message, fieldErrors[], hint}`.

The actor always comes from the authenticated request (`req.actor`), never from tool arguments.

Navigator approval records for MCP must persist an immutable, validated proposal: tool name, canonical input, requester, domain/entity/resource, risk/context, governance/authority decision snapshot, schema/contract version, and proposal hash. Approval resolution must derive the approver from authenticated identity, verify eligibility/assignment, and never accept an arbitrary `actorId` from a request body. MCP approvals must be distinguishable from existing Navigator-action approvals; the latter retain their current execution path.

## 8. Protocol surface

- Keep `GET /functions` and `POST /invoke` for the UI and hub.
- Add a stateless Streamable HTTP endpoint at `/api/v1/mcp/rpc` (JSON-RPC 2.0: `initialize`, `tools/list`, `tools/call`). POST requests use JSON responses; GET returns 405, and the server does not issue session IDs or SSE streams.
- `tools/list` accepts `?domain=` and `?entity=` so the AI layer can load 10-15 tools per turn (important for small local models).
- The integration hub's `mcpCatalog.ts` stays a thin proxy.
- Validate `Origin`, required `Accept`/`Content-Type` headers, JSON-RPC request/notification shapes, and authentication. Accepted notifications/responses receive 202 with an empty body.

## 9. Security

- Writes always pass authority/governance gates; reads are domain-scoped.
- Per-actor rate limits and row caps.
- Tool results are data, never instructions. Human confirmation is a Navigator approval, not a model-issued token or model assertion.
- Navigator approval must preserve exact MCP input, bind the decision to authenticated eligible approvers, and hand execution back to foundation-erp with retry-safe idempotency.
- Tests assert a low-tier actor can never reach `AVAILABLE` on a higher-tier action.

## 10. Implementation plan

| Phase | Deliverable | Exit criteria |
|---|---|---|
| 0. Registry foundation | Add the typed registry, Zod-to-JSON-Schema conversion, handler mapping, and drift tests. Migrate existing tools incrementally while retaining `/functions` and `/invoke`. | Every existing catalog tool has one schema and handler; hypermedia references resolve; existing `/invoke` behavior and tests remain green. |
| 1. Read model and tools | Add the centralized read-model registry and generated read tools for every intentionally MCP-exposed table in every supported domain. Reuse the whitelist in `/query` without silently widening its exposure. Deliver H2R first, then P2P/O2C, R2R, INV, BOM, PROJ, TAX/ITR/SYS as table metadata and read policy permit. | Schema validation and coverage tests pass; reads are parameterized, capped, and exclude PII/secrets; ambiguous find results return candidates without guessing. |
| 2. Write contracts | Add input/output schemas and state guards to all write tools; migrate handler bindings domain by domain out of the `switch`. | No write tool lacks a contract; invalid inputs and states fail before handler dispatch; domain-service transaction/business rules are preserved. |
| 3. Next steps | Add next-step, available-create, and actor-work tools from registry metadata, state guards, hypermedia links, and authority/governance evaluation. | Table-driven state x authority tests pass; eligibility shown in discovery is rechecked at execution and by Navigator before assignment. |
| 4. Navigator approval integration | Add MCP-specific approval records/proposal metadata, actor-bound approver assignment and resolution, and a durable authenticated handoff to a Foundation MCP executor. Keep existing Navigator action approvals on their current path. Use one Navigator approval flow for all human confirmation; retire `confirmToken`. Revalidate exact input/state/policy and use idempotent execution. | Approver identity cannot be spoofed; approved tool/input is immutable; requester and approver are separately audited; approval and retries execute the tool at most once; failed execution is observable and recoverable. |
| 5. MCP protocol | Add stateless Streamable HTTP JSON-RPC at `/api/v1/mcp/rpc`, with `initialize`, filtered `tools/list`, and `tools/call`; no session or SSE support. | Protocol tests cover headers, Origin, notifications, errors, authentication, and a standard client can list/call tools. |
| 6. Hardening and evaluation | Add rate limits, row/tool budgets, audit review, and a bounded model-loop harness for representative read, proposal, approval, and rejection scenarios. | Security and behavior tests pass; agreed evaluation threshold is met before the AI layer depends on MCP v2. |
| 7. Documentation | Update Foundation ERP and Navigator architecture/integration docs and this implementation record from verified behavior. | Docs match the shipped contracts and rollout path. |

Phases 0-5 are the core MCP and approval integration. Phase 6 hardens and evaluates it; Phase 7 records the verified design.

## 11. Decisions (agreed)

1. Gateway lives in foundation-erp; other services call it.
2. Only `find_*` tools resolve names; writes are ID-only.
3. Foundation ERP owns MCP write execution; Navigator owns MCP approval records and human resolution.
4. All writes requiring human confirmation use Navigator Approvals. Low-risk writes execute automatically only when authority, governance, and risk policy allow; no separate confirmation token.
5. Approved MCP proposals are immutable and execute only through the Foundation MCP executor. Navigator's existing action approvals remain compatible and keep their current path.
6. The MCP HTTP endpoint is stateless Streamable HTTP with JSON responses; sessions and SSE are out of scope.
7. MCP returns facts; ranking is done by the new AI layer.
8. Reads are restricted at domain level initially; finer rules later.

## 12. Risks

- The `switch` migration is large; migrate incrementally with the drift test as a safety net.
- Small local models may choose tools poorly when many are offered; mitigated by `tools/list` filters and `describe_*` tools.
- Authority and governance calls add latency to next-steps; batch per entity and cache per request.
- Static hypermedia `requiredTier` values may disagree with the authority engine; the engine becomes the source of truth and static values are removed after Phase 3.
- Navigator's current post-approval executor rebuilds Navigator actions and may derive payloads from notes; MCP approval handling must bypass that path and execute the stored, validated tool input in Foundation ERP.
- Navigator approval routes currently accept resolver `actorId` in the request body and do not persist approver assignments; MCP approval work must bind identity to authenticated context and check eligible approvers before approval/rejection/escalation.
- Navigator and Foundation ERP have separate databases. Use a durable, retryable approval-to-execution handoff and a Foundation idempotency record so an outage or lost response cannot create duplicate writes.
- MCP tool/schema changes while a proposal is pending can make approved input stale. Persist the contract version/hash, revalidate at execution, and expose stale/failed proposals for resolution rather than silently translating them.
- Read-model expansion can expose data through both MCP and `/query`; registry migration must preserve explicit exclusions and prevent accidental widening.
