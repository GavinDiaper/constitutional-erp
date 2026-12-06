import { proxyMcpRpc } from '$lib/server/mcpRpcProxy';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = ({ request, locals, url }) => proxyMcpRpc({
	request,
	url,
	accessToken: locals.accessToken
});
