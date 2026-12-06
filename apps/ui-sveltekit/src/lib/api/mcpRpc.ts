const protocolVersion = '2025-06-18';

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface McpTool {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
}

export class McpRpcClient {
	private initialized?: Promise<void>;
	private nextId = 0;

	private async send(method: string, params?: Record<string, unknown>, filter?: { domain?: string; entity?: string }, notification = false): Promise<unknown> {
		const id = notification ? undefined : ++this.nextId;
		const query = new URLSearchParams();
		if (filter?.domain) query.set('domain', filter.domain);
		if (filter?.entity) query.set('entity', filter.entity);
		const response = await fetch(`/api/mcp/rpc${query.size ? `?${query}` : ''}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'mcp-protocol-version': protocolVersion },
			body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params ? { params } : {}) }),
			cache: 'no-store'
		});
		if (notification && response.status === 202) return undefined;
		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			throw new Error(`MCP returned an invalid response (HTTP ${response.status})`);
		}
		if (!response.ok) {
			const detail = record(payload) && typeof payload.detail === 'string' ? payload.detail : `MCP request failed (HTTP ${response.status})`;
			throw new Error(detail);
		}
		if (!record(payload) || payload.jsonrpc !== '2.0' || payload.id !== id) {
			throw new Error('MCP returned an invalid response');
		}
		if (record(payload.error)) {
			throw new Error(typeof payload.error.message === 'string' ? payload.error.message : 'MCP protocol error');
		}
		if (!('result' in payload)) throw new Error('MCP returned an invalid response');
		return payload.result;
	}

	private async connect(): Promise<void> {
		if (!this.initialized) {
			this.initialized = (async () => {
				const result = await this.send('initialize', {
					protocolVersion, capabilities: {}, clientInfo: { name: 'constitutional-erp-ui', version: '1.0.0' }
				});
				if (!record(result) || result.protocolVersion !== protocolVersion) throw new Error('MCP protocol negotiation failed');
				await this.send('notifications/initialized', undefined, undefined, true);
			})();
		}
		try {
			await this.initialized;
		} catch (error) {
			this.initialized = undefined;
			throw error;
		}
	}

	async listTools(filter?: { domain?: string; entity?: string }): Promise<McpTool[]> {
		await this.connect();
		const result = await this.send('tools/list', undefined, filter);
		if (!record(result) || !Array.isArray(result.tools) || !result.tools.every((tool: unknown) =>
			record(tool) && typeof tool.name === 'string' && typeof tool.description === 'string' && record(tool.inputSchema))) {
			throw new Error('MCP returned an invalid tool list');
		}
		return result.tools as McpTool[];
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
		await this.connect();
		const result = await this.send('tools/call', { name, arguments: args });
		if (!record(result)) throw new Error('MCP returned an invalid tool result');
		if (result.isError === true) {
			const content = Array.isArray(result.content) ? result.content[0] : undefined;
			if (record(content) && typeof content.text === 'string') {
				try {
					const error: unknown = JSON.parse(content.text);
					if (record(error) && typeof error.message === 'string') throw new Error(error.message);
				} catch (error) {
					if (!(error instanceof SyntaxError)) throw error;
				}
			}
			throw new Error('MCP tool failed');
		}
		if (!record(result.structuredContent)) throw new Error('MCP returned an invalid tool result');
		return result.structuredContent;
	}
}
