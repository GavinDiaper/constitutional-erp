export interface McpApprovalSummary {
	approvalRequestId: string;
	requesterId: string;
	domain: string;
	toolName: string;
	entityType: string;
	entityId: string | null;
	riskLevel: string;
	requiredTier: number;
	createdAt: string;
}

export interface McpApprovalDetail {
	approvalRequestId: string;
	status: 'PENDING';
	proposalHash: string;
	proposal: {
		toolName: string;
		input: Record<string, unknown>;
		requesterId: string;
		domain: string;
		entityType: string;
		entityId: string | null;
		riskLevel: string;
		contractVersion: string;
		context: Record<string, unknown>;
		decisionSnapshot: Record<string, unknown>;
	};
	requiredTier: number;
	reasons: string[];
	createdAt: string;
}

export interface McpApprovalStatus {
	approvalRequestId: string;
	status: 'PENDING' | 'APPROVED' | 'REJECTED';
	executionStatus: 'NOT_SCHEDULED' | 'PENDING' | 'RETRYING' | 'CONFIRMED';
	deliveryAttempts: number | null;
	createdAt: string;
	resolvedAt: string | null;
}

async function request<T>(path: string, method: 'GET' | 'POST' = 'GET'): Promise<T> {
	const response = await fetch(`/api/mcp-approvals${path}`, { method, cache: 'no-store' });
	if (!response.ok) {
		const payload: unknown = await response.json().catch(() => null);
		const detail = payload && typeof payload === 'object' && 'detail' in payload ? payload.detail : null;
		throw new Error(typeof detail === 'string' ? detail : `MCP approval request failed (${response.status})`);
	}
	return response.json() as Promise<T>;
}

export function listMcpApprovals(cursor?: string): Promise<{ approvals: McpApprovalSummary[]; nextCursor: string | null }> {
	const params = new URLSearchParams({ limit: '25' });
	if (cursor) params.set('cursor', cursor);
	return request(`?${params}`);
}

export function getMcpApproval(id: string): Promise<McpApprovalDetail> {
	return request(`/${encodeURIComponent(id)}`);
}

export function decideMcpApproval(id: string, decision: 'approve' | 'reject'): Promise<{ approvalRequestId: string; status: 'APPROVED' | 'REJECTED' }> {
	return request(`/${encodeURIComponent(id)}/${decision}`, 'POST');
}

export function getMcpApprovalStatus(id: string): Promise<McpApprovalStatus> {
	return request(`/${encodeURIComponent(id)}/status`);
}
