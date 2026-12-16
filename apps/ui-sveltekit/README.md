# sv

Everything you need to build a Svelte project, powered by [`sv`](https://github.com/sveltejs/cli).

## Creating a project

If you're seeing this, you've probably already done this step. Congrats!

```sh
# create a new project
npx sv create my-app
```

To recreate this project with the same configuration:

```sh
# recreate this project
npx sv@0.13.0 create --template minimal --types ts --add eslint vitest="usages:unit" tailwindcss="plugins:none" sveltekit-adapter="adapter:node" --install npm ConstitutionalERP-UI-SvelteKit
```

## Developing

Once you've created a project and installed dependencies with `npm install` (or `pnpm install` or `yarn`), start a development server:

```sh
npm run dev

# or start the server and open the app in a new browser tab
npm run dev -- --open
```

## Building

To create a production version of your app:

```sh
npm run build
```

You can preview the production build with `npm run preview`.

> To deploy your app, you may need to install an [adapter](https://svelte.dev/docs/kit/adapters) for your target environment.

## MCP Approvals

The Approvals page also lists MCP approvals for the signed-in identity. Review the proposal before approving or rejecting it; approval schedules delivery and does not guarantee execution. Requesters can check an approval ID's execution status on the same page. The UI server forwards the session JWT to Mesh and needs `MESH_GATEWAY_URL` and `MESH_GATEWAY_API_KEY` configured. MCP delivery requires Navigator's separately configured delivery worker.

Navigator's reviewed MCP tools panel can look up employees, positions, suppliers, customers and legal entities, show assignment next steps, preview an existing assignment's activation, and request approval. It uses the signed-in user rather than the legacy actor selector. The proposal retry key is kept in the current tab's session storage; keep the tab open after an uncertain result so the same key can be retried. The AI workspaces and model tool-calling loop are not yet connected.

## Postman Process Flows

The Canvas landing page can render domain process flow sequences generated from the FoundationERP Postman collection.

Generate flow artifacts with:

```sh
npm run flows:generate
```

Optional override:

```sh
FLOW_COLLECTION_PATH="D:/path/to/FoundationERP.postman_collection.json" npm run flows:generate
```

Generated artifact path:

- `src/lib/flows/generated/foundation-process-flows.json`

Landing deep-link parameters:

- `tab`: `o2c` | `p2p` | `r2r` | `hcm`
- `flow`: variant key such as `base`, `vat5`, `rc5`
- `flowView`: `mermaid` | `list` | `hidden`
- `highlight`: flow step id to highlight in list view

Entity process pages include a domain flow context card with:

- Mermaid diagram or list view (or hidden mode)
- inferred current/next step highlighting
- deep link to Canvas landing with selected variant and highlighted step

Generator warnings now include drift checks against process-graph canonical transitions (from transition registry imports).
