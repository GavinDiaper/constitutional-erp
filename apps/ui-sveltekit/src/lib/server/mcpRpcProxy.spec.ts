import { afterEach, describe, expect, it, vi } from 'vitest';
import { proxyMcpRpc } from './mcpRpcProxy';
import { McpRpcClient } from '$lib/api/mcpRpc';
import { activationKey } from '$lib/api/mcpActivationKey';

const url = new URL('http://ui.example/api/mcp/rpc?domain=h2r&entity=Assignment');
function request(origin: string | null = url.origin) {
	const headers: Record<string, string> = {
		'content-type': 'application/json', 'mcp-protocol-version': '2025-06-18', 'x-actor-id': 'forged'
	};
	if (origin) headers.origin = origin;
	return new Request(url, { method: 'POST', headers, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
}

afterEach(() => vi.unstubAllGlobals());

describe('MCP RPC proxy', () => {
	it('forwards the user JWT, filters and protocol version without actor headers or Origin', async () => {
		const fetchMock = vi.fn().mockResolvedValue(Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [] } }));
		vi.stubGlobal('fetch', fetchMock);
		const response = await proxyMcpRpc({ request: request(), url, accessToken: 'jwt' });
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		const [target, init] = fetchMock.mock.calls[0];
		expect(target).toBe('http://localhost:4003/mesh/mcp-v2/rpc?domain=h2r&entity=Assignment');
		expect(init.headers.authorization).toBe('Bearer jwt');
		expect(init.headers['mcp-protocol-version']).toBe('2025-06-18');
		expect(init.headers['x-actor-id']).toBeUndefined();
		expect(init.headers.origin).toBeUndefined();
		expect(init.redirect).toBe('error');
	});

	it('refuses missing sessions, cross-origin requests and invalid filters', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		expect((await proxyMcpRpc({ request: request(), url, accessToken: null })).status).toBe(401);
		for (const origin of [null, 'https://other.example']) {
			expect((await proxyMcpRpc({ request: request(origin), url, accessToken: 'jwt' })).status).toBe(403);
		}
		const badUrl = new URL('http://ui.example/api/mcp/rpc?domain=h2r&domain=p2p');
		expect((await proxyMcpRpc({ request: request(), url: badUrl, accessToken: 'jwt' })).status).toBe(400);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('preserves accepted notifications and retry information', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(new Response(null, { status: 202 }))
			.mockResolvedValueOnce(Response.json({ detail: 'Rate limited' }, { status: 429, headers: { 'retry-after': '30' } }));
		vi.stubGlobal('fetch', fetchMock);
		expect((await proxyMcpRpc({ request: request(), url, accessToken: 'jwt' })).status).toBe(202);
		const limited = await proxyMcpRpc({ request: request(), url, accessToken: 'jwt' });
		expect(limited.status).toBe(429);
		expect(limited.headers.get('retry-after')).toBe('30');
	});

	it('rejects oversized JSON requests without forwarding them', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const large = new Request(url, {
			method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json' },
			body: 'x'.repeat(1024 * 1024 + 1)
		});
		expect((await proxyMcpRpc({ request: large, url, accessToken: 'jwt' })).status).toBe(413);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('connects the UI client through the proxy and reuses a key after a lost proposal response', async () => {
		const keys: string[] = [];
		const fetchMock = vi.fn(async (target: string, init: RequestInit) => {
			if (target.startsWith('/api/mcp/rpc')) {
				const requestUrl = new URL(target, url.origin);
				const headers = new Headers(init.headers);
				headers.set('origin', requestUrl.origin);
				return proxyMcpRpc({
					request: new Request(requestUrl, { ...init, headers }), url: requestUrl, accessToken: 'jwt'
				});
			}
			expect(target).toBe('http://localhost:4003/mesh/mcp-v2/rpc');
			const headers = new Headers(init.headers);
			expect(headers.get('authorization')).toBe('Bearer jwt');
			expect(headers.has('origin')).toBe(false);
			const message = JSON.parse(String(init.body)) as {
				id?: number; method: string; params?: { arguments?: { idempotencyKey?: string } }
			};
			if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
			if (message.method === 'initialize') {
				return Response.json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18' } });
			}
			const key = message.params?.arguments?.idempotencyKey;
			expect(key).toBeDefined();
			keys.push(key ?? '');
			if (keys.length === 1) return Response.json({ detail: 'Response lost' }, { status: 503 });
			return Response.json({
				jsonrpc: '2.0', id: message.id,
				result: { structuredContent: { status: 'PROPOSED', approvalRequestId: 'approval-1' }, content: [] }
			});
		});
		vi.stubGlobal('fetch', fetchMock);
		const values = new Map<string, string>();
		const storage = {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => { values.set(key, value); }
		};
		const client = new McpRpcClient();
		const invoke = () => client.callTool('h2r_activate_assignment', {
			assignmentId: 'assignment-1',
			idempotencyKey: activationKey(storage, 'assignment-1', () => '12345678-1234-4234-8234-123456789abc')
		});
		await expect(invoke()).rejects.toThrow('Response lost');
		expect((await invoke()).status).toBe('PROPOSED');
		expect(keys).toEqual(['12345678-1234-4234-8234-123456789abc', '12345678-1234-4234-8234-123456789abc']);
	});
});
