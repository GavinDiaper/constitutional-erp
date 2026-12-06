import { afterEach, describe, expect, it, vi } from 'vitest';
import { proxyMcpApprovals } from './mcpApprovalsProxy';

const id = '12345678-1234-4234-8234-123456789abc';
const url = new URL('http://ui.example/api/mcp-approvals?limit=25&cursor=next');

afterEach(() => vi.unstubAllGlobals());

describe('MCP approval proxy', () => {
	it('forwards only the signed-in token and configured API key, retaining pagination', async () => {
		const fetchMock = vi.fn().mockResolvedValue(Response.json({ approvals: [], nextCursor: null }));
		vi.stubGlobal('fetch', fetchMock);
		const response = await proxyMcpApprovals({ method: 'GET', path: '', url, origin: null, accessToken: 'jwt' });
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		const [target, init] = fetchMock.mock.calls[0];
		expect(target).toBe('http://localhost:4003/mesh/mcp-approvals?limit=25&cursor=next');
		expect(init.headers.authorization).toBe('Bearer jwt');
		expect(init.headers['x-api-key']).toBeTruthy();
		expect(init.headers['x-actor-id']).toBeUndefined();
		expect(init.redirect).toBe('error');
	});

	it('requires the real session token and same-origin decisions', async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal('fetch', fetchMock);
		const decisionUrl = new URL(`http://ui.example/api/mcp-approvals/${id}/approve`);
		expect((await proxyMcpApprovals({
			method: 'GET', path: '', url, origin: null, accessToken: null
		})).status).toBe(401);
		for (const origin of [null, 'https://other.example']) {
			expect((await proxyMcpApprovals({
				method: 'POST', path: `${id}/approve`, url: decisionUrl, origin, accessToken: 'jwt'
			})).status).toBe(403);
		}
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('limits targets and forwards detail, status and decisions without following redirects', async () => {
		const fetchMock = vi.fn().mockImplementation(async () => Response.json({ status: 'APPROVED' }));
		vi.stubGlobal('fetch', fetchMock);
		const targetUrl = new URL(`http://ui.example/api/mcp-approvals/${id}`);
		for (const path of [id, `${id}/status`]) {
			expect((await proxyMcpApprovals({ method: 'GET', path, url: targetUrl, origin: null, accessToken: 'jwt' })).status).toBe(200);
		}
		expect((await proxyMcpApprovals({
			method: 'POST', path: `${id}/approve`, url: targetUrl, origin: targetUrl.origin, accessToken: 'jwt'
		})).status).toBe(200);
		expect(fetchMock.mock.calls[2][1].body).toBeUndefined();
		for (const path of ['../mcp-v2/invoke', `${id}/other`, `${id}/status/approve`]) {
			expect((await proxyMcpApprovals({
				method: 'POST', path, url: targetUrl, origin: targetUrl.origin, accessToken: 'jwt'
			})).status).toBe(400);
		}
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it('surfaces Mesh failures without caching or leaking network errors', async () => {
		vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('secret upstream URL')));
		const response = await proxyMcpApprovals({ method: 'GET', path: '', url, origin: null, accessToken: 'jwt' });
		expect(response.status).toBe(502);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.text()).not.toContain('secret');
	});
});
