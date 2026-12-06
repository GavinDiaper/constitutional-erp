import { resolveSubsystemConfig } from './hubProxy';

const uuid = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const detailPath = new RegExp(`^${uuid}(?:/status)?$`);
const decisionPath = new RegExp(`^${uuid}/(?:approve|reject)$`);

function failure(status: number, detail: string): Response {
	return Response.json({ detail }, { status, headers: { 'cache-control': 'no-store' } });
}

export async function proxyMcpApprovals(input: {
	method: 'GET' | 'POST';
	path: string;
	url: URL;
	origin: string | null;
	accessToken: string | null;
}): Promise<Response> {
	if (!input.accessToken) return failure(401, 'A signed-in user is required');
	if (input.method === 'POST' && input.origin !== input.url.origin) {
		return failure(403, 'A same-origin request is required');
	}
	const valid = input.method === 'GET'
		? input.path === '' || detailPath.test(input.path)
		: decisionPath.test(input.path);
	if (!valid || (input.path !== '' && input.url.search !== '')) {
		return failure(400, 'Invalid MCP approval request');
	}
	const config = resolveSubsystemConfig('mesh-gateway');
	const base = config.baseUrl.replace(/\/$/, '').replace(/\/api\/v1$/, '');
	const path = input.path ? `/${input.path}` : '';
	try {
		const response = await fetch(`${base}/mesh/mcp-approvals${path}${input.url.search}`, {
			method: input.method,
			headers: { 'x-api-key': config.apiKey, authorization: `Bearer ${input.accessToken}`, accept: 'application/json' },
			redirect: 'error',
			signal: AbortSignal.timeout(10_000)
		});
		return new Response(await response.text(), {
			status: response.status,
			headers: {
				'content-type': response.headers.get('content-type') ?? 'application/json',
				'cache-control': 'no-store'
			}
		});
	} catch {
		return failure(502, 'Mesh approval service is unavailable');
	}
}
