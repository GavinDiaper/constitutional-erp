import { resolveSubsystemConfig } from './hubProxy';

function failure(status: number, detail: string): Response {
	return Response.json({ detail }, { status, headers: { 'cache-control': 'no-store' } });
}

async function readBody(request: Request): Promise<string | null> {
	if (!request.body) return '';
	const reader = request.body.getReader();
	const decoder = new TextDecoder();
	let size = 0;
	let body = '';
	while (true) {
		const chunk = await reader.read();
		if (chunk.done) return body + decoder.decode();
		size += chunk.value.byteLength;
		if (size > 1024 * 1024) {
			await reader.cancel();
			return null;
		}
		body += decoder.decode(chunk.value, { stream: true });
	}
}

export async function proxyMcpRpc(input: {
	request: Request;
	url: URL;
	accessToken: string | null;
}): Promise<Response> {
	if (!input.accessToken) return failure(401, 'A signed-in user is required');
	if (input.request.headers.get('origin') !== input.url.origin) {
		return failure(403, 'A same-origin request is required');
	}
	if (!/^application\/json(?:\s*;|$)/i.test(input.request.headers.get('content-type') ?? '')) {
		return failure(415, 'Content-Type must be application/json');
	}
	const keys = [...input.url.searchParams.keys()];
	if (keys.some((key) => key !== 'domain' && key !== 'entity') ||
		new Set(keys).size !== keys.length) {
		return failure(400, 'Invalid MCP query filter');
	}
	const version = input.request.headers.get('mcp-protocol-version');
	let body: string | null;
	try {
		body = await readBody(input.request);
	} catch {
		return failure(400, 'Unable to read MCP request');
	}
	if (body === null) return failure(413, 'MCP request is too large');
	const config = resolveSubsystemConfig('mesh-gateway');
	const base = config.baseUrl.replace(/\/$/, '').replace(/\/api\/v1$/, '');
	try {
		const response = await fetch(`${base}/mesh/mcp-v2/rpc${input.url.search}`, {
			method: 'POST',
			headers: {
				'x-api-key': config.apiKey,
				authorization: `Bearer ${input.accessToken}`,
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				...(version ? { 'mcp-protocol-version': version } : {})
			},
			body,
			redirect: 'error',
			signal: AbortSignal.timeout(30_000)
		});
		const headers = new Headers({
			'content-type': response.headers.get('content-type') ?? 'application/json',
			'cache-control': 'no-store'
		});
		const retryAfter = response.headers.get('retry-after');
		if (retryAfter) headers.set('retry-after', retryAfter);
		return new Response(response.status === 202 ? null : await response.text(), { status: response.status, headers });
	} catch {
		return failure(502, 'Mesh MCP service is unavailable');
	}
}
