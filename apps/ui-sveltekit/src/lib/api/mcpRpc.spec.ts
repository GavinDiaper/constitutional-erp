import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpRpcClient } from './mcpRpc';
import { activationKey, previousActivationKey } from './mcpActivationKey';

afterEach(() => vi.unstubAllGlobals());

function rpc(id: number, result: unknown): Response {
	return Response.json({ jsonrpc: '2.0', id, result });
}

describe('MCP client', () => {
	it('negotiates once, lists filtered tools and returns structured tool results', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(rpc(1, { protocolVersion: '2025-06-18' }))
			.mockResolvedValueOnce(new Response(null, { status: 202 }))
			.mockResolvedValueOnce(rpc(2, { tools: [{ name: 'h2r_find_employee', description: 'Find', inputSchema: { type: 'object' } }] }))
			.mockResolvedValueOnce(rpc(3, { content: [{ type: 'text', text: '{}' }], structuredContent: { candidates: [] } }));
		vi.stubGlobal('fetch', fetchMock);
		const client = new McpRpcClient();
		expect((await client.listTools({ domain: 'h2r' }))[0].name).toBe('h2r_find_employee');
		expect(await client.callTool('h2r_find_employee', { text: 'Alice' })).toEqual({ candidates: [] });
		expect(fetchMock).toHaveBeenCalledTimes(4);
		expect(fetchMock.mock.calls[2][0]).toBe('/api/mcp/rpc?domain=h2r');
		expect(JSON.parse(fetchMock.mock.calls[3][1].body).params).toEqual({ name: 'h2r_find_employee', arguments: { text: 'Alice' } });
	});

	it('surfaces tool errors and allows a failed initialization to be retried', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(Response.json({ detail: 'Unauthorized' }, { status: 401 }))
			.mockResolvedValueOnce(rpc(2, { protocolVersion: '2025-06-18' }))
			.mockResolvedValueOnce(new Response(null, { status: 202 }))
			.mockResolvedValueOnce(rpc(3, { isError: true, content: [{ type: 'text', text: '{"message":"Read forbidden"}' }] }));
		vi.stubGlobal('fetch', fetchMock);
		const client = new McpRpcClient();
		await expect(client.listTools()).rejects.toThrow('Unauthorized');
		await expect(client.callTool('h2r_find_employee', { text: 'Alice' })).rejects.toThrow('Read forbidden');
	});
});

describe('activation proposal retry key', () => {
	it('reuses the persisted key across retries and fails when it cannot persist', () => {
		const data = new Map<string, string>();
		const storage = {
			getItem: (key: string) => data.get(key) ?? null,
			setItem: (key: string, value: string) => { data.set(key, value); }
		};
		const generate = vi.fn(() => '12345678-1234-4234-8234-123456789abc');
		expect(activationKey(storage, 'assignment-1', generate)).toBe('12345678-1234-4234-8234-123456789abc');
		expect(activationKey(storage, 'assignment-1', generate)).toBe('12345678-1234-4234-8234-123456789abc');
		expect(generate).toHaveBeenCalledTimes(1);
		expect(previousActivationKey(storage, 'assignment-1')).toBe('12345678-1234-4234-8234-123456789abc');
		expect(previousActivationKey(storage, 'another-assignment')).toBeNull();
		data.set('mcp.activation.assignment-1', 'invalid');
		expect(() => activationKey(storage, 'assignment-1', generate)).toThrow('Stored proposal key is invalid');
		const unavailable = { getItem: () => null, setItem: () => { throw new Error('Storage disabled'); } };
		expect(() => activationKey(unavailable, 'assignment-2', generate)).toThrow('Storage disabled');
	});
});
