# Foundation ERP

Canonical Foundation ERP kernel for ConstitutionalERP with O2C, P2P, and R2R process surfaces.

## Security Boundary

- HTTPS, TLS policy, cipher policy, optional mTLS, certificate rotation, and HTTP-to-HTTPS redirect or reject are enforced at ingress/reverse proxy.
- Node.js service accepts trusted internal HTTP traffic only.
- Node.js service enforces schema validation, API key/token checks (when passed), domain logic, state transitions, and event emission.
- Governance, authority, and constitutional constraints are enforced by ConstitutionalERP Mesh, not this service.

## Quickstart

1. Install dependencies.
2. Run migrations.
3. Start development server.

```bash
npm install
npm run migrate
npm run dev
```

## Environment

See `.env.example` for defaults.

Local runs load values from `.env` automatically. Keep `postman/FoundationERP.local.postman_environment.json` aligned with your local `API_KEY`, `INGRESS_ID_VALUE`, and port.

## API Roots

- Health: `GET /health`
- O2C Hypermedia: `/api/v1/o2c/*`
- P2P Hypermedia: `/api/v1/p2p/*`
- R2R Hypermedia: `/api/v1/r2r/*`
- Inventory: `/api/v1/inv/*`
- BOM: `/api/v1/bom/*`
- Projects: `/api/v1/projects/*`
- MCP: `/api/v1/mcp/functions` and `/api/v1/mcp/invoke`
- Events feed: `/api/v1/events?limit=100&after=<timestamp>`
- Table query API: `/api/v1/query/tables`, `/api/v1/query/:table?limit=100&offset=0`, `/api/v1/query/:table/:id`

## Required Headers for `/api/v1/*`

- `x-ingress-id: foundation-ingress` (or configured value)
- `x-api-key: <configured API key>`

The internal MCP approval handoff additionally requires a dedicated `NAVIGATOR_MCP_HANDOFF_SECRET` of at least 32 characters, distinct from the Mesh and Foundation proposal secrets. It executes only approved assignment activation, after verifying the stored proposal, current policy, assignment state and approver eligibility. A signed handoff can recover a lost proposal response by matching the original requester and idempotency key. Execution and its idempotency record commit together. Navigator's delivery worker is disabled by default; enable and configure it explicitly to deliver approvals. Deploy Foundation before Navigator when upgrading the handoff format.

The limited `/api/v1/mcp/v2/invoke` route accepts request-bound actor assertions from Mesh using a matching, dedicated `MCP_MESH_ASSERTION_SECRET` of at least 32 characters, distinct from the other assertion secrets. It requires `AUTHORITY_ENGINE_URL` and `AUTHORITY_ENGINE_API_KEY`. It supports `h2r_find_position`, minimal `h2r_find_employee`, `p2p_find_supplier`, `o2c_find_customer` and `r2r_find_legal_entity` name/ID lookups, `erp_get_my_work` (assigned and currently eligible pending MCP approvals), and `h2r_activate_assignment`; the latter also requires `GOVERNANCE_ENGINE_URL` and `GOVERNANCE_ENGINE_API_KEY`. Supplier and customer lookups require read authority in their respective domains, do not search email, and return only IDs, names and scores. Legal entity lookup requires R2R read authority, searches only name and ID, and omits currency, locale and parent entity data. My-work requires `NAVIGATOR_URL`, `NAVIGATOR_API_KEY`, and the separately signed Mesh-to-Navigator read assertion. A `dryRun: true` returns a policy preview for assignment activation without creating a proposal. Otherwise a nonblank `idempotencyKey` (at most 200 characters), `NAVIGATOR_URL`, `NAVIGATOR_API_KEY`, and a distinct shared `FOUNDATION_MCP_PROPOSAL_SECRET` of at least 32 characters are required to create a Navigator approval. Retries must use the same key and input. Other calls remain unavailable on this route. This does not secure the legacy `/api/v1/mcp/invoke` endpoint.

`erp_get_next_steps` supports assignment activation only and additionally requires `PGE_URL` and `PGE_API_KEY`. It fails closed when Process Graph is unavailable or its replayed state differs from Foundation; it also requires Authority and Governance for policy evaluation. Returned next steps are advisory and do not bypass the approval or execution checks.

The internal `/api/v1/mcp/rpc` endpoint implements stateless MCP Streamable HTTP (version `2025-06-18`) for the same reviewed v2 tools. Clients should connect through Mesh's `/mesh/mcp-v2/rpc`; Foundation requires a request-bound Mesh assertion and rejects requests carrying `Origin`. The endpoint has a per-process limit of 60 tool calls per actor per minute, separate from the legacy and v2 REST endpoints. See the MCP v2 implementation design for deployment limits and call arguments.

## Postman And Newman

Integration Hub developers should start with the API guide in `docs/IntegrationHub-API-Guide.md` and use `docs/IntegrationHub-Endpoint-Reference.md` for a shorter implementation reference.

Postman assets are located in `postman/`:

- `postman/FoundationERP.postman_collection.json`
- `postman/FoundationERP.local.postman_environment.json`

Run Postman tests from CLI with Newman:

```bash
npm run build
npm run migrate
npm start
```

`npm start` loads local settings from `.env`, including `PORT`, `API_KEY`, and `INGRESS_ID_VALUE`.

In a second terminal:

```bash
npm run test:postman
```

Newman writes reports to `reports/newman/`:

- `results.json`
- `results.xml` (JUnit)

Optional overrides when your local server is not on defaults:

```bash
POSTMAN_BASE_URL=http://localhost:3001 POSTMAN_API_KEY=change-me POSTMAN_INGRESS_ID=foundation-ingress npm run test:postman
```
