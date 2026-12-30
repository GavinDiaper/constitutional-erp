# MCP v2: Technical Design & Implementation Plan

Status: implementation in progress. The registry, generated read tools, initial write contracts, approval persistence, a limited authenticated MCP v2 path, approved assignment activation and a stateless MCP protocol endpoint exist; broader reviewed reads, gated writes and next-step discovery remain to be implemented. This plan supersedes the older confirmation-token design.

## 1. Current state

| Piece | Location | Gap |
|---|---|---|
| Function catalog and registry | `services/foundation-erp/src/api/mcp/catalog.ts`, `registry.ts`, `writeContracts.ts` | Registry definitions have generated write contracts; the catalog and handlers are still maintained separately and must pass handler-coverage validation. |
| `GET /functions`, `POST /invoke` | `services/foundation-erp/src/api/mcp/mcp.routes.ts` | Registry-backed dispatch exists, but invocation has no authority/governance gate, dry-run, or Navigator approval integration. |
| Generic read API and generated read tools | `services/foundation-erp/src/api/query.routes.ts`, `services/foundation-erp/src/api/mcp/readModel.ts` | The shared whitelist and read generators exist; domain-level visibility and a complete PII/secrets review remain necessary. |
| Hypermedia `links` with `mcpFunction` and `governance.{riskLevel, requiredTier}` | `services/foundation-erp/src/api/hypermedia/*.routes.ts` | State-valid next steps exist, but the required tier is static and never compared to the caller. |
| Authority engine: `/authority/check`, `/eligible-approvers` | `services/authority-engine` | Not wired into next-step discovery. |
| Governance engine: `/governance/evaluate` (EXECUTE / REQUEST_APPROVAL / REJECT) | `services/governance-engine` | Not wired into discovery. |
| Navigator `nextSteps`, `rank`, `actions`, and approvals | `services/navigator-ai/src/services/navigatorService.ts` | Discovery still uses a Navigator playbook; existing approval handling is not suitable for immutable MCP proposals. |

The hypermedia links already map each next step to an MCP function and a governance tier. This design promotes them into the MCP contract and adds authority-aware evaluation.

## 2. Principles

1. **One source of truth.** Each function is a single registry entry (schema, handler, read/write flag, risk, governance tag). Catalog and dispatcher are generated from it.
2. **The model proposes, the server decides.** Every call runs the same authority and governance gates regardless of caller.
3. **Reads are free, writes are gated.** The model may loop over reads. Low-risk writes execute only when policy allows; all writes needing human confirmation use Navigator approvals.
4. **Names in, IDs out.** Only `find_*` read tools resolve names. Write tools take IDs only.
5. **Standard protocol.** Add JSON-RPC MCP (`tools/list`, `tools/call`) alongside the existing REST surface.

## 3. Architecture

```
AI layer (later) ──tools/list, tools/call──► MCP Gateway (foundation-erp /api/v1/mcp)
 (Ollama/OpenAI loop)                         ├─ Registry (schemas, handlers, flags)
                                              ├─ Read tools (get/list/find/describe)
                                              ├─ Next-steps resolver ─► PGE links + state guards
                                              │                      ─► Authority engine (tier/eligibility)
                                              │                      ─► Governance engine (mode)
                                              ├─ Write tools ─► gate (authority + governance)
                                              │                  ├─ low-risk execution ─► domain service
                                              │                  └─ Navigator approval ─► MCP executor
                                              └─ Audit: event log + governance_decision_log
```

Location decision: the gateway and MCP executor stay in foundation-erp. Navigator owns approval records and human resolution; it returns approved MCP proposals through an authenticated, retryable, idempotent internal handoff rather than executing them through its existing Navigator-action path.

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

### 5.2 Phase 1 as built

- `readModel.ts` is a static per-table config validated against the live schema (`validateReadModel()`, covered by `test/mcp-read-tools.test.ts`). The internal MCP execution journal is intentionally excluded.
- About 35 tables that were not previously in `/query` (contracts, timesheets, proj_task, tax, itr, inv lot/serial/bin, sys tables and others) are now whitelisted, so `/query` is widened as well as MCP.
- `h2r_employee.email` is excluded from all read output as PII.
- The reviewed MCP v2 catalog currently exposes H2R employee/position/assignment/employee-skill/employee-availability/employee-cost-rate/labor-rate-card/timesheet/import-batch/timesheet-line/credential/authority-rule/vendor-rate/contractor-accrual reads, P2P supplier/requisition/requisition-line/purchase-order/purchase-order-line/goods-receipt/supplier-invoice/invoice-timesheet-accrual/AP-payment lookups, O2C customer/contract/contract-version/quote/quote-line/sales-order/sales-order-line/invoice/invoice-line/payment/shipment lookups, R2R account-segment-value/COA-combination-rule/rule-condition/segment-definition/legal-entity lookups, INV SKU/organization/bin lookups, and PROJ project/WBS lookups. Sensitive employee, proficiency, availability, compensation, period, cost, import, requester, supplier, PO, line, invoice, credential, authority, contract, quote, sales-order, shipment, account-link, rule conditions, segment metadata, accrual and payment fields are excluded from lookup results.
- `p2p_get_requisition` accepts `{"id":"..."}` and returns the requisition ID, state, total, currency, needed-by date and version after a P2P requisition read-authority check. Requester, department and line details are excluded. Unlike a lookup, this intentionally exposes the requisition total to callers with domain-level read access.
- `p2p_list_requisition_lines` accepts `{"requisitionId":"...","limit":25,"cursor":"..."}`; limit and cursor are optional, and limit is capped at 100. It checks P2P read authority for both the requisition and its lines, and returns line descriptions, quantities, prices and tax details ordered by line ID. Use `nextCursor` for the next page; it is null on the last page. The descriptions are user-entered text and, like the commercial details, are visible to callers with domain-level read authority. Pages reflect current data rather than a fixed snapshot.
- `p2p_create_requisition` accepts `department`, uppercase three-letter `currencyCode`, `neededByDate` (YYYY-MM-DD) and `legalEntityId`. REST uses `{"functionName":"p2p_create_requisition","input":{...},"idempotencyKey":"..."}`; MCP places the input fields and `idempotencyKey` together in tool arguments. Set `dryRun: true` instead of supplying a key to evaluate policy without creating anything. The requester is always the authenticated employee, never an input. Foundation checks P2P read access and evaluates Authority and Governance for `create` with zero amount and the supplied context. It executes only when both allow and Governance does not require approval, escalate, or flag Medium/High risk; approval-required creation is not yet available. An atomic transaction records the Draft, its event and the authenticated creation provenance in `mcp_requisition_creation` (migration 070). The event records the policy decisions. The key is scoped to the requester and this creation tool; a retry with identical input returns the same ID even if the original response was lost, while different input conflicts. Replays still require current read authority but do not reevaluate creation policy. Existing requisitions are not backfilled with verified provenance.
- `p2p_add_requisition_line` adds an untaxed line only to a Draft requisition that has authenticated creation provenance for the same requester. REST uses `requisitionId`, `expectedVersion`, `description`, positive `quantity`, nonnegative `unitPrice`, and an idempotency key; MCP tool arguments use the same fields plus `idempotencyKey`, or `dryRun: true` for preview. Authority and Governance evaluate the projected server-side total and require parent and line read authority. Tax-bearing or negative historical lines fail closed. The write is atomic and idempotent (migration 071), verifies the exact version and projected total, and records requester provenance in the domain event. Approval-required or stale/changed writes are not executed.
- `p2p_update_requisition_line` and `p2p_remove_requisition_line` mutate only untaxed lines on a Draft requisition with matching authenticated creation provenance. Both require `requisitionId`, `requisitionLineId`, `expectedVersion` and an idempotency key (or `dryRun: true` for preview); update also requires a new nonblank description, positive quantity and nonnegative unit price. They verify exact parent and line context, evaluate the projected total through Authority and Governance, and execute atomically (migration 072). Tax-bearing lines and stale or mismatched state/versions fail closed. Approval-required mutations are not enabled.
- `p2p_submit_requisition` now supports dry-run policy preview and approval proposals. Submission requires an MCP-created requisition with matching authenticated provenance. The proposal stores an immutable P2P submission snapshot in the existing `mcp_proposal_request` table, uses idempotency for retries, and remains in Draft until Navigator approval is delivered. Authority evaluates action `approve`; Governance evaluates `p2p_requisition_approved`. The approval handoff rechecks Draft state, exact context, self-approval, approver tier/eligibility and policy before executing `submitRequisition` once. Human decisions remain in the existing UI.
- `p2p_convert_requisition_to_po` previews or proposes conversion of an Approved, MCP-provenanced requisition to a Draft purchase order. It copies all requisition lines and server-derived totals, requires a verified supplier and legal entity, and remains exact about requisition/supplier/total state through proposal and handoff. Medium-risk conversion uses the existing human approval UI and approved-execution journal. Execution is at-most-once and retries do not revalidate the now-converted requisition state after the journal proves the original handoff executed.
- `p2p_approve_po` previews or proposes approval of a Draft purchase order. Authority evaluates `approve`; Governance evaluates `p2p_po_approved`. The proposal is immutable and idempotent, remains at PO `Draft`, and is delivered to the existing human approval UI. Approved handoff rechecks PO state, exact totals/line context, self-approval, approver eligibility and current policy before changing the PO to `Approved` exactly once.
- `p2p_send_po` sends an Approved purchase order to the supplier. REST/MCP input requires `poId` and the exact server `expectedVersion`, plus `dryRun: true` or `idempotencyKey`. Foundation verifies P2P read authority, PO state, supplier and line totals, evaluates Authority and Governance for `send`, and executes `Approved -> Sent` atomically exactly once (migration 073). Replays return the same result when the key and input match; stale versions and conflicting keys fail closed.
- `p2p_create_goods_receipt` creates a Draft goods receipt from a Sent or PartiallyReceived PO. REST/MCP input requires `poId`, exact `expectedPoVersion`, and `dryRun: true` or `idempotencyKey`. Foundation verifies P2P read authority for the PO and goods receipt, authenticated employee identity, supplier and server-derived PO totals, and evaluates Authority and Governance for `create`. Execution is atomic and idempotent (migration 074); stale PO versions, invalid states and conflicting keys fail closed.
- `p2p_goods_receipt_receive` moves a Draft goods receipt to `Received`; `p2p_goods_receipt_accept` moves a `Received` receipt to `Accepted`. Both require exact receipt and PO versions plus `dryRun: true` or `idempotencyKey`. Acceptance also requires `isPartial`. Foundation rechecks receipt/PO state, parent totals and authenticated identity, evaluates Authority and Governance, and executes atomically and idempotently (migration 075). Acceptance updates the PO to `PartiallyReceived` or `FullyReceived`; stale versions and conflicting retries fail closed.
- `p2p_create_supplier_invoice` creates a Draft supplier invoice from an Accepted goods receipt. It requires exact receipt and PO versions plus `dryRun: true` or `idempotencyKey`; optional invoice/due dates and currency may be supplied. Foundation derives the supplier and amount due from the server PO, rejects caller-supplied totals and duplicate invoice creation, evaluates Authority and Governance, and executes atomically and idempotently (migration 076). Stale receipt/PO versions and conflicting retries fail closed.
- `p2p_validate_invoice` moves a Draft supplier invoice to `Validated`. It requires the invoice ID, exact invoice version, and `dryRun: true` or `idempotencyKey`. Foundation rechecks the invoice's supplier, PO/receipt lineage, received state and amount matching, evaluates Authority and Governance, and executes atomically and idempotently (migration 077). If policy requires approval, the write fails closed pending the separate approved-invoice path; stale or conflicting requests fail closed.
- `p2p_submit_requisition` is **preview-only**. Invoke it with `{"functionName":"p2p_submit_requisition","input":{"requisitionId":"..."},"dryRun":true}` on REST, or `{"requisitionId":"...","dryRun":true}` as MCP tool arguments. It checks P2P read authority, Draft state, a finite nonnegative server-stored total, and that the free-text requester matches the authenticated actor and an existing employee. Authority and Governance evaluate the `submit` action with current requisition context; changed state or incomplete policy evaluation fails closed. The result always includes `executionEnabled: false`; `AVAILABLE` means only that this preview found no policy block, not that submission is enabled. No proposal or mutation is created. Matching the free-text requester to an employee does **not** establish creation provenance, so approved execution must not rely on this preview as proof of requester identity. Existing UI approval decisions remain unchanged.
- Tool names: `<domain>_get_<entity>`, `_list_<plural>`, `_find_<entity>`, `_describe_<entity>`. If the name already exists in the legacy catalog, the existing tool is kept. Tables without a PK (views) get list and describe only.
- New domains `tax`, `itr` and `sys` exist for read tools. Mesh gateway governance does not yet know them, so reads must be exempted in Phase 4/5.
- Cross-cutting: `erp_list_tables`, `erp_get_history`, `authority_get_profile`, `authority_list_eligible_approvers`, `gov_get_parameters`. The authority and governance tools call the engines over HTTP (`AUTHORITY_ENGINE_URL`, `GOVERNANCE_ENGINE_URL`) and return 503 when unconfigured.
- `erp_get_approvals` is deferred to the next-steps phase, because approvals live in navigator-ai and mesh-gateway.

### 5.3 Phase 2 write contracts

- Every catalog write tool is enriched by `writeContracts.ts` with a Zod input schema and JSON Schema metadata. Required identifiers and fields are validated before handler dispatch; numeric inputs are type/range checked and known enums are constrained.
- Stateful operations carry a table/key/state-column guard. `/invoke` returns 404 for a missing entity and 409 when the current state is not in the tool's allowed `from` states. The guard reads only whitelisted static table/column metadata; domain services remain the final transition authority.
- Every write exposes an output schema. Since service projections differ and are not yet normalized, the initial schema describes an open object rather than claiming a false per-entity shape; result validation/normalization remains future work.
- The legacy `switch` has been replaced with named handler entries bound directly to each registry definition. Those handlers call the existing domain services, preserving their transaction and business-rule behavior.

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
4. **Input hints**: pre-fill IDs from the entity; for child-creating actions return required fields from the schema.

The first `erp_get_next_steps` implementation supports only `{"entityType":"Assignment","entityId":"..."}` and reports only the reviewed `h2r_activate_assignment` action; it does not claim to list all possible assignment actions. Invoke it through the authenticated MCP v2 route. Foundation checks H2R read authority, compares its current state and activation guard with the actor-independent Process Graph transition, and evaluates the same action Authority and Governance checks used by activation previews. It fetches current eligible approvers when approval is required; at most 100 are returned with `eligibleApproversTruncated` indicating a longer list. `BLOCKED_APPROVAL` means no approvers are currently eligible. A medium-risk activation remains `NEEDS_APPROVAL` even when governance mode is `EXECUTE`. A stale graph state, unavailable or malformed dependency, or assignment change during evaluation fails closed; Process Graph may lag while events are being ingested. Configure Foundation's `PGE_URL` and `PGE_API_KEY` as well as Authority and Governance. This result is advisory, not permission to execute: policy, state and eligibility are checked again during proposal and delivery. The legacy MCP invocation cannot call this tool.

Also: `erp_get_available_creates(domain)` (creatable entities and prerequisites, replacing `nextStepPlaybook`) and `erp_get_my_work()` (pending approvals the actor can resolve). The first implementation of `erp_get_my_work` covers MCP approvals only; legacy Navigator and Mesh approvals are not included.

Ranking: the MCP layer returns facts; ranking belongs to the new AI layer.

## 7. Write path and invoke loop

Loop (in the AI layer): `model -> tool_call -> POST /invoke (or tools/call) -> result -> model`, max ~8 steps per turn.

Inside `/invoke` for writes:
1. Validate input against the zod schema (400 with `fieldErrors` the model can use to retry).
2. Check the state guard.
3. Run authority and governance.
4. EXECUTE with Low risk runs the handler only when policy permits. Medium/High risk or governance REQUEST_APPROVAL creates a Navigator approval and returns `{status: "PROPOSED", preview, approvalRequestId}`. There is no separate confirmation-token flow.
5. REJECT returns reasons. Navigator resolves the approval but does not execute the MCP tool. It records an immutable proposal containing the exact validated tool name and input, requester, policy snapshot, contract version, and proposal hash.
6. After approval, an authenticated, durable and retryable handoff invokes the Foundation MCP executor. Foundation rechecks the proposal, state, authority and governance against the approval evidence, and executes the original input at most once using a persistent idempotency key.
7. Audit the proposal, approval and execution, recording requester and approver separately (`governance_decision_log`, Navigator events, and domain events with `viaMcp: true`).

Additions: `dryRun` (gates only, returns preview) and `idempotencyKey` (safe retries). Errors are structured: `{code, message, fieldErrors[], hint}`.

The actor always comes from authenticated request context, never from tool arguments. MCP approval resolution must bind the approver to authenticated identity and verify eligibility and assignment; Navigator's current body-supplied `actorId` is not sufficient. Existing Navigator-action approvals retain their existing execution path.

Navigator now has MCP-specific proposal, assignment and handoff-outbox tables. The internal store persists canonical proposal data and detects idempotency conflicts, atomically records approval and its pending handoff, and prevents legacy Navigator action resolution from replaying MCP proposals. `POST /mesh/mcp-approvals/:approvalRequestId/approve` and `/reject` require a verified user JWT and forward an action-bound signed assertion; Navigator verifies it and rechecks Authority eligibility and assignment. The two services require the same `MESH_ASSERTION_SECRET` of at least 32 characters, and Mesh requires a non-default JWT secret for these routes.

Approvers can discover pending MCP work using `GET /mesh/mcp-approvals` and inspect the immutable proposal using `GET /mesh/mcp-approvals/:approvalRequestId`. Both require Mesh's API key and a verified user JWT, even when legacy JWT enforcement is optional. Navigator returns only requests assigned to the caller for which Authority currently considers the caller eligible; unassigned, ineligible and no-longer-pending details return 404. The list returns `{approvals, nextCursor}` with summary fields, ordered by creation time and ID; `limit` is 1-100 (default 50), and `nextCursor` is null at the end. The detail includes the input, server-derived context, policy snapshot and reasons, so it must be treated as sensitive. Both responses use `Cache-Control: no-store`, verify stored proposal integrity, and fail closed on Authority errors. Navigator's internal read assertions bind the actor and either `["list", limit, cursorOrNull]` or `["detail", approvalRequestId]` using HMAC-SHA256 over `JSON.stringify(["navigator-mcp-approval-read-v1", timestamp, actorId, ...target])`.

The registry includes `erp_get_my_work`, callable through the MCP protocol endpoint or via `POST /mesh/mcp-v2/invoke` with `{"functionName":"erp_get_my_work","input":{"limit":50}}`. It returns the same assigned, currently eligible pending MCP approval summaries and cursor as the inbox; `limit` is optional (1-100, default 50) and `cursor` is optional. `erp_get_approval` accepts `{"approvalRequestId":"..."}` and returns the immutable proposal only to an assigned, currently eligible approver. `erp_get_approval_status` accepts the same input and returns decision and execution status only to the requester after a current Authority check. Approval decisions remain in the human-facing UI through the separate Mesh approval routes; MCP tools do not resolve approvals. Thus MCP is not the sole entry point for human approval decisions. The legacy Foundation invocation fails closed for these tools. Mesh signs both the Foundation invocation and a separate Navigator assertion bound to the verified actor and read target. Foundation forwards that assertion and its configured Navigator API key without possessing Navigator's Mesh assertion secret; Navigator validates the assertion and rechecks access. Foundation and Mesh validate upstream responses, reject redirects, and return no-store responses. Configure Foundation's `NAVIGATOR_URL` and `NAVIGATOR_API_KEY` and the existing shared Mesh/Navigator `MESH_ASSERTION_SECRET`.

Requesters can query `GET /mesh/mcp-approvals/:approvalRequestId/status` with Mesh's API key and a verified user JWT. Navigator scopes the lookup to the original requester and makes a fresh domain read Authority check with the proposal's lowercased entity type; it requires `allowed`, an active tier of at least 1, and an effective tier meeting the required tier. Unknown or other users' requests return 404; denied reads return 403 and Authority failures fail closed. The no-store response contains `approvalRequestId`, `status` (`PENDING`, `APPROVED`, or `REJECTED`), `executionStatus`, `deliveryAttempts`, `createdAt`, and nullable `resolvedAt`. Execution is `NOT_SCHEDULED` until approval, `PENDING` while delivery has no recorded failure, `RETRYING` after a failed attempt, and `CONFIRMED` only once Navigator has recorded a matching Foundation execution acknowledgement. `RETRYING` does not guarantee that the disabled-by-default worker is running. An unconfirmed request may already have executed if an acknowledgement was lost; only `CONFIRMED` establishes that Navigator observed it. Raw delivery errors are never included. Mesh binds the separate read assertion target `["status", approvalRequestId]` to the verified actor.

The UI Approvals page separately displays MCP approvals assigned to the signed-in user, loads immutable proposal input, context and policy before a decision, and allows requesters to check status by approval ID. The UI's dedicated server proxy forwards the session JWT and configured Mesh API key, not the selected legacy actor; decisions require a same-origin POST. Responses are not cached. MCP approval and execution remain distinct, and the legacy Mesh approval list is unchanged.

Navigator's reviewed MCP tools panel uses the Streamable HTTP endpoint through a same-origin UI server proxy. It lists tools, finds employees and positions without selecting ambiguous matches, shows assigned MCP work and assignment next steps, and lets the user preview and explicitly request approval for activation of an existing assignment. It uses the signed-in identity, not Navigator's legacy actor selector. The UI stores a proposal retry key per assignment in session storage before sending; retries in the same tab reuse that key, including after a lost response. The retry button is available for that assignment even after a reload or state change. Foundation scopes the key to the requester. If the tab is lost a new tab may generate a different key, so an unknown outcome should be resolved before making a new request. The AI workspaces are not yet wired to MCP, and Navigator does not yet have an LLM tool-calling loop.

Foundation sends assignment activation proposals to Navigator's `POST /api/v1/mcp-approvals`. The route requires Navigator's API key and a distinct `FOUNDATION_MCP_PROPOSAL_SECRET` (at least 32 characters), shared only with Foundation. The sender signs `JSON.stringify(["navigator-mcp-proposal-v1", timestamp, bodyHash])` using HMAC-SHA256, where `timestamp` is milliseconds since epoch and `bodyHash` is the lowercase SHA-256 hex digest of `JSON.stringify(body)`; send the timestamp and lowercase signature in `x-foundation-assertion-time` and `x-foundation-assertion-signature`. Assertions expire after five minutes. The body contains `proposal`, `idempotencyKey`, `requiredTier`, and `reasons`; Navigator obtains assignments directly from Authority and rejects unsupported domains and empty approver lists. Foundation durably reserves the exact request before sending it, so a retry after a lost response returns the original approval; changed input conflicts. If an approval is resolved before Foundation records the approval ID, the signed handoff can bind it to the matching requester, idempotency key, exact proposal and tier without waiting for a caller retry. Pending or rejected requests still require a caller retry to recover a lost creation response.

Navigator's delivery component persists retry counts, backoff and expiring leases, checks the stored proposal hash and approval evidence, and signs a handoff containing the proposal and approver identity. It only records delivery after Foundation returns a matching `EXECUTED` acknowledgement. Its worker is disabled by default; setting `MCP_DELIVERY_ENABLED=true` starts it after Navigator is ready. Set `NAVIGATOR_MCP_HANDOFF_SECRET` to the same distinct 32+ character secret as Foundation, and configure `FOUNDATION_ERP_URL`, a non-default `FOUNDATION_ERP_API_KEY`, and Foundation's ingress header and ID (`FOUNDATION_ERP_INGRESS_ID_HEADER` and `FOUNDATION_ERP_INGRESS_ID`). Non-loopback Foundation URLs must use HTTPS. Invalid enabled-worker configuration prevents startup. The worker polls every five seconds when idle or after failure, logs failures, and respects persisted exponential backoff; inspect the outbox's `last_error` and `next_attempt_at` for proposals that remain pending. A shutdown stops new polls and waits for an in-flight delivery.

Foundation's `POST /api/v1/mcp/approved-executions` executes only assignment activation, after binding the handoff to its stored proposal and rechecking the requester, policy, assignment facts, approval tier and current approver eligibility. The signed handoff includes the requester-scoped idempotency key; older handoffs without it remain accepted only when the approval ID is already bound. The domain mutation and execution journal commit atomically; identical retries acknowledge the committed result even if state or policy later changes. Existing journal hashes remain compatible when the new key is included. Deploy Foundation before Navigator when upgrading: an older Foundation rejects the new field and Navigator will retry until Foundation is upgraded. The endpoint requires `NAVIGATOR_MCP_HANDOFF_SECRET` (at least 32 characters and distinct from the Mesh and proposal secrets), Foundation's API key and ingress header. The assertion uses HMAC-SHA256 over `JSON.stringify(["foundation-mcp-execution-v1", timestamp, bodyHash])` with the lowercase SHA-256 hex digest of the JSON body, in `x-navigator-assertion-time` and `x-navigator-assertion-signature`. A committed execution acknowledgement is HTTP 200 with `{approvalRequestId, proposalHash, status: "EXECUTED"}`.

The new `POST /mesh/mcp-v2/invoke` requires a verified JWT even in optional-JWT mode. Mesh forwards the validated body and JWT actor to Foundation's `POST /api/v1/mcp/v2/invoke` using a request-bound HMAC assertion. Both services require the same dedicated `MCP_MESH_ASSERTION_SECRET` (at least 32 characters), distinct from other assertion secrets; Mesh also requires a non-default JWT signing secret. Foundation permits `h2r_find_position` and `h2r_find_employee` after a fresh Authority read check for the relevant resource requiring an active H2R tier of at least 1. Employee lookup accepts only `text` and optional `limit` (1-25); it returns IDs, names and scores, but not email, employment state, timestamps or other employee fields. The reviewed `p2p_find_supplier` and `o2c_find_customer` similarly require an active read tier of at least 1 in P2P and O2C respectively. Each searches name and ID only and returns IDs, names and scores without email, addresses, status, timestamps or other fields. `r2r_find_legal_entity` requires active R2R read authority, searches legal-entity name and ID only, and returns IDs, names and scores without currency, locale, parent entity or timestamps. Name and ID are intentionally exposed for name resolution under domain-level read access. Ambiguous results never supply a resolved ID. Both MCP v2 endpoints use `Cache-Control: no-store`. It also supports `{"functionName":"h2r_activate_assignment","input":{"assignmentId":"..."},"dryRun":true}`: after H2R visibility and state checks, Authority and Governance evaluate the authenticated actor and server-derived assignment facts. The response reports `BLOCKED_AUTHORITY`, `BLOCKED_GOVERNANCE`, or `NEEDS_APPROVAL` with the required tier, and makes no changes or proposal. Without `dryRun`, the caller supplies a nonblank `idempotencyKey` of at most 200 characters and receives a `PROPOSED` result. Missing policy data and entity changes during evaluation fail closed. Other writes and unreviewed reads return 503 on this new route pending write gates and the PII/cross-domain read review. This does not secure or replace the legacy `/invoke` and Mesh MCP routes, whose existing behavior remains unchanged.

## 8. Protocol surface

- Keep `GET /functions` and `POST /invoke` for the UI and hub.
- Stateless Streamable HTTP is available to clients at `/mesh/mcp-v2/rpc`, backed by Foundation's internal `/api/v1/mcp/rpc`. It supports MCP `2025-06-18`, `initialize`, `ping`, `tools/list`, `tools/call` and notifications; POST returns JSON or a bodyless 202, GET returns 405, and there are no sessions or SSE. After initialization clients must send `MCP-Protocol-Version: 2025-06-18`; unsupported or absent versions are rejected. Only single JSON-RPC messages are supported.
- Mesh requires its API key and a verified user JWT, even when legacy JWT enforcement is optional. Its signed Foundation assertion binds the actor, message, filters and protocol-version header; `erp_get_my_work` also uses the separate Navigator assertion. Calls reuse the existing v2 Authority, Governance and Navigator approval paths. Both endpoints reject every request carrying an `Origin` header; browser-origin clients are not supported. Use TLS outside trusted local networks.
- `tools/list` accepts `?domain=` and `?entity=` as endpoint URL filters. Only reviewed tools are listed. For `h2r_activate_assignment`, MCP `arguments` contain `assignmentId` and either `dryRun: true` or a nonblank `idempotencyKey`; proposals and previews have the same meaning as on `/invoke`. Tool results include JSON text and structured content; expected execution failures use `isError`.
- Foundation limits protocol tool calls to 60 per actor per minute per Foundation process; 429 responses include `Retry-After`. The limiter is in memory, resets on restart and is not shared across instances or with the REST `/invoke` route. Deployments need an additional shared ingress limit for a cluster-wide guarantee.
- The integration hub's `mcpCatalog.ts` stays a thin proxy.

## 9. Security

- Writes always gated; reads domain-scoped.
- Per-actor rate limits and row caps.
- Tool results are data, never instructions. Writes require server-side confirmation and cannot be talked past.
- Tests assert a low-tier actor can never reach `AVAILABLE` on a higher-tier action.

## 10. Implementation plan

| Phase | Deliverable | Exit criteria |
|---|---|---|
| 0. Foundation | Registry type, zod to JSON Schema, catalog and dispatcher generated from registry, drift test. | `/invoke` behaviour unchanged; existing tests pass. |
| 1. Reads | **Scope: read access to every whitelisted table in every domain** (o2c, p2p, r2r, h2r, inv, bom, proj, tax, and the governance/navigation tables the query API exposes), not just name lookup. Each whitelisted table, including H2R positions, assignments, credentials and authority rules, gets get/list/find/describe tools generated from the `query.routes.ts` table map plus per-entity config (label column, filterable columns, state column). Delivery order is only a sequencing choice: H2R first (it unblocks name-to-ID), then P2P and O2C, then R2R, INV, BOM, PROJ, TAX. Cross-cutting history, approvals and authority-profile tools. | Every whitelisted table is reachable by get/list/find/describe tools. A coverage test fails if a whitelisted table has no read tools. Ambiguous names return candidates. |
| 2. Write schemas | `inputSchema`, `stateGuard`, `outputSchema` for all write functions, migrated domain by domain from the `switch`. | No write function without a schema; contract test green; business handlers no longer depend on the legacy switch. |
| 3. Next-steps | `erp_get_next_steps`, `erp_get_available_creates`, `erp_get_my_work`. | Table-driven tests of entity state x actor tier, incl. requisition approve / add-lines. |
| 4. Gated writes | Authority and governance gate in `/invoke`; PROPOSED, dryRun, idempotency, and Navigator approval integration for all human confirmation. Add immutable proposals, authenticated eligible approvers and durable handoff to the Foundation executor. | Low-tier actor blocked; medium-risk returns a Navigator approval; approval retries execute the exact input at most once; failures are observable and recoverable. |
| 5. Protocol | JSON-RPC endpoint, `tools/list` filters, per-domain tool budget. | A standard MCP client can list and call tools. |
| 6. Hardening and eval | Rate limits, audit review, error-shape polish, loop harness against Ollama (Qwen 3B/7B) with scenarios: "assign Alice to Analyst", "approve REQ-12", "what can I do with this PO?". | Agreed pass-rate before the new AI layer starts. |
| 7. Docs | Update `FoundationERP v2 - Design.md` and `NavigatorLocalLLM.md`. | |

Phases 0-4 are the core; 5-6 make it consumable by the AI layer.

## 11. Decisions (agreed)

1. Gateway lives in foundation-erp; other services call it.
2. Only `find_*` tools resolve names; writes are ID-only.
3. Confirmation: low-risk auto-execution only when policy allows; all human confirmation goes through Navigator approvals, not a separate token.
4. MCP returns facts; ranking is done by the new AI layer.
5. Reads restricted at domain level initially; finer rules later.
6. Navigator owns MCP approval decisions; Foundation ERP executes approved MCP tools. MCP approvals must not use Navigator's existing action replay.
7. MCP uses stateless Streamable HTTP with JSON responses and no SSE sessions.
8. Mesh Gateway verifies user JWTs and supplies signed service-to-service actor assertions for MCP calls and Navigator approval decisions. The new paths must require verified identity even if the gateway's legacy optional-JWT mode is enabled.

## 12. Risks

- Catalog metadata and handlers remain separate; startup coverage validation detects missing and unlisted handlers.
- Small local models may choose tools poorly when many are offered; mitigated by `tools/list` filters and `describe_*` tools.
- Authority and governance calls add latency to next-steps; batch per entity and cache per request.
- Static hypermedia `requiredTier` values may disagree with the authority engine; the engine becomes the source of truth and static values are removed after Phase 3.
- Navigator currently accepts resolver identity in the request body and reconstructs approved actions; MCP approvals need authenticated eligible approvers and immutable inputs, and must bypass that replay path.
- Separate Navigator and Foundation databases require a durable handoff and atomic Foundation-side idempotency tied to the domain transaction; a retry after a lost response must not duplicate a write.
- Current Foundation actor middleware can accept actor headers or fall back to a system actor. MCP gates and reads cannot rely on that as authenticated end-user identity without a trusted assertion boundary.
