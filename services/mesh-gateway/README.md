# Mesh Gateway

Mesh Gateway is the constitutional enforcement point between clients and backend systems exposed through pluggable adapters.

## Key Guarantees

- Explicit actor identity: all filtered reads and action requests require a dedicated actor header.
- Decision orchestration: Authority and Governance checks run before execution.
- Approval workflow: task lifecycle persisted in SQLite.
- Readiness gating: `/mesh/ready` returns 503 until Authority, Governance, and at least one registered adapter are ready.

## Commands

- `npm install`
- `npm run migrate`
- `npm run dev`
- `npm run build`

## Environment

Copy values from `.env.example` into your local environment.

- `PORT` defaults to `4003`
- `ACTOR_ID_HEADER` defaults to `x-actor-id`
- `FOUNDATION_ADAPTER_BASE_URL` defaults to `http://localhost:3000`
- `AUTHORITY_ENGINE_URL` defaults to `http://localhost:4001`
- `GOVERNANCE_ENGINE_URL` defaults to `http://localhost:4002`
- `NAVIGATOR_URL` and `NAVIGATOR_API_KEY` identify the Navigator service for MCP approval resolution. Use TLS on non-local connections.
- `MESH_ASSERTION_SECRET` must match Navigator's value and contain at least 32 characters. MCP approval resolution also requires a non-default `JWT_SIGNING_SECRET`, even if `MESH_REQUIRE_JWT` is disabled.
- `MCP_MESH_ASSERTION_SECRET` must match Foundation's value, contain at least 32 characters, and be distinct from the legacy Mesh and JWT signing secrets.

## Routing

- Mesh resource routes require an explicit adapter prefix: `/mesh/:adapterId/:domain/:resource/:id`
- Mesh action routes require an explicit adapter prefix: `/mesh/:adapterId/:domain/:resource/:id/:action`
- Administrative routes remain adapter-agnostic: `/mesh/ready` and `/mesh/approvals/...`
- `GET /mesh/mcp-approvals` lists the verified user's assigned, currently eligible pending MCP approvals. Use `limit` (1-100, default 50) and the returned `nextCursor` for pagination. `GET /mesh/mcp-approvals/:approvalRequestId` returns the immutable proposal and policy snapshot for an eligible assignee. These endpoints require a user JWT and return `Cache-Control: no-store`; Authority failures do not return proposal data.
- `GET /mesh/mcp-approvals/:approvalRequestId/status` lets the original requester check approval and delivery states after a fresh domain read Authority check. `CONFIRMED` means Navigator recorded Foundation's execution acknowledgement; pending or retrying delivery may already have executed if the acknowledgement was lost. This endpoint requires a user JWT and returns `Cache-Control: no-store`.
- `POST /mesh/mcp-approvals/:approvalRequestId/approve` and `/reject` require a valid user JWT and forward a signed, action-bound actor assertion to Navigator. Navigator checks assignment and current Authority eligibility; its delivery worker must be explicitly enabled and configured.
- `POST /mesh/mcp-v2/invoke` requires a valid user JWT and signs the actor and invocation for Foundation. It supports `h2r_find_position`, minimal `h2r_find_employee`, `p2p_find_supplier`, `o2c_find_customer` and `r2r_find_legal_entity` name/ID lookups, `erp_get_my_work` for eligible assigned MCP approvals, `erp_get_next_steps` for assignment activation, and `h2r_activate_assignment` as a dry run or an approval proposal with `idempotencyKey`. My-work additionally requires the shared Mesh/Navigator assertion secret and Foundation's Navigator connection; next steps require Foundation's Process Graph connection. Other reads and writes return 503. Legacy MCP routes are not protected by this new boundary.
- `/mesh/mcp-v2/rpc` provides stateless Streamable HTTP for these reviewed tools. It requires the Mesh API key and a verified user JWT, rejects requests with an `Origin` header, and supports MCP version `2025-06-18` only. GET returns 405; no SSE or sessions are used. Optional `domain` and `entity` URL parameters filter `tools/list`. For assignment activation, pass `assignmentId` and either `dryRun: true` or `idempotencyKey` in tool arguments. Foundation limits protocol calls to 60 per actor per minute per process; deploy a shared ingress limiter for multiple instances.
- Future ERP adapters can be registered beside Foundation and selected without changing the canonical Mesh action model
