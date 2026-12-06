import { afterEach, describe, expect, it, vi } from 'vitest';
import { decideMcpApproval, getMcpApprovalStatus, listMcpApprovals } from './mcpApprovals';

afterEach(() => vi.unstubAllGlobals());

describe('MCP approval client', () => {
	it('uses the dedicated proxy for pagination and decisions', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(Response.json({ approvals: [], nextCursor: null }))
			.mockResolvedValueOnce(Response.json({ approvalRequestId: 'id', status: 'APPROVED' }));
		vi.stubGlobal('fetch', fetchMock);
		await listMcpApprovals('cursor');
		await decideMcpApproval('id', 'approve');
		expect(fetchMock.mock.calls[0][0]).toBe('/api/mcp-approvals?limit=25&cursor=cursor');
		expect(fetchMock.mock.calls[1][0]).toBe('/api/mcp-approvals/id/approve');
		expect(fetchMock.mock.calls[1][1]).toEqual({ method: 'POST', cache: 'no-store' });
	});

	it('preserves unconfirmed execution status and surfaces Mesh errors', async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(Response.json({
				approvalRequestId: 'id', status: 'APPROVED', executionStatus: 'RETRYING',
				deliveryAttempts: 1, createdAt: '2026-01-01T00:00:00Z', resolvedAt: '2026-01-01T00:00:00Z'
			}))
			.mockResolvedValueOnce(Response.json({ detail: 'Read forbidden' }, { status: 403 }));
		vi.stubGlobal('fetch', fetchMock);
		expect((await getMcpApprovalStatus('id')).executionStatus).toBe('RETRYING');
		await expect(getMcpApprovalStatus('id')).rejects.toThrow('Read forbidden');
	});
});
