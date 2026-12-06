import { proxyMcpApprovals } from '$lib/server/mcpApprovalsProxy';
import type { RequestHandler } from './$types';

const handle: RequestHandler = ({ request, params, locals, url }) => proxyMcpApprovals({
	method: request.method === 'POST' ? 'POST' : 'GET',
	path: params.path ?? '',
	url,
	origin: request.headers.get('origin'),
	accessToken: locals.accessToken
});

export const GET = handle;
export const POST = handle;
