<script lang="ts">
	import { resolve } from '$app/paths';
	import { McpRpcClient, type McpTool } from '$lib/api/mcpRpc';
	import { activationKey, previousActivationKey } from '$lib/api/mcpActivationKey';

	const client = new McpRpcClient();
	let tools: McpTool[] = [];
	let lookupKind: 'h2r_find_employee' | 'h2r_find_position' | 'h2r_find_assignment' | 'h2r_find_employee_skill' | 'h2r_find_employee_availability' | 'h2r_find_employee_cost_rate' | 'h2r_find_labor_rate_card' | 'h2r_find_timesheet' | 'h2r_find_timesheet_import_batch' | 'h2r_find_timesheet_line' | 'h2r_find_credential' | 'h2r_find_authority_rule' | 'h2r_find_vendor_rate' | 'h2r_find_contractor_accrual' | 'p2p_find_supplier' | 'p2p_find_requisition' | 'p2p_find_requisition_line' | 'p2p_find_purchase_order' | 'p2p_find_purchase_order_line' | 'p2p_find_goods_receipt' | 'p2p_find_supplier_invoice' | 'p2p_find_supplier_invoice_timesheet_accrual' | 'p2p_find_ap_payment' | 'o2c_find_customer' | 'o2c_find_contract' | 'o2c_find_contract_version' | 'o2c_find_quote' | 'o2c_find_quote_line' | 'o2c_find_sales_order' | 'o2c_find_sales_order_line' | 'o2c_find_invoice' | 'o2c_find_invoice_line' | 'o2c_find_payment' | 'o2c_find_shipment' | 'r2r_find_account_segment_value' | 'r2r_find_coa_combination_rule' | 'r2r_find_coa_combination_rule_condition' | 'r2r_find_coa_segment_definition' | 'r2r_find_legal_entity' | 'inv_find_sku' | 'inv_find_organization' | 'inv_find_bin' | 'proj_find_project' | 'proj_find_wbs_element' = 'h2r_find_employee';
	let lookupText = '';
	let assignmentId = '';
	let preview: Record<string, unknown> | null = null;
	let result: Record<string, unknown> | null = null;
	let resultLabel = '';
	let busy = false;
	let error = '';
	let retryAvailable = false;

	async function run(label: string, action: () => Promise<Record<string, unknown>>) {
		if (busy) return;
		busy = true;
		error = '';
		result = null;
		try {
			result = await action();
			resultLabel = label;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'MCP request failed';
		} finally {
			busy = false;
		}
	}

	async function discover() {
		if (busy) return;
		busy = true;
		error = '';
		try {
			tools = await client.listTools();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Unable to list MCP tools';
		} finally {
			busy = false;
		}
	}

	async function previewActivation() {
		preview = null;
		await run('Activation preview', async () => {
			const value = await client.callTool('h2r_activate_assignment', { assignmentId: assignmentId.trim(), dryRun: true });
			preview = value;
			return value;
		});
	}

	async function proposeActivation() {
		if (!preview || preview.availability !== 'NEEDS_APPROVAL') return;
		await run('Approval proposal', async () => {
			const id = assignmentId.trim();
			const idempotencyKey = activationKey(sessionStorage, id, () => crypto.randomUUID());
			retryAvailable = true;
			return client.callTool('h2r_activate_assignment', { assignmentId: id, idempotencyKey });
		});
	}

	async function retryActivation() {
		await run('Approval proposal retry', async () => {
			const id = assignmentId.trim();
			const idempotencyKey = previousActivationKey(sessionStorage, id);
			if (!idempotencyKey) throw new Error('No stored proposal retry key exists for this assignment');
			return client.callTool('h2r_activate_assignment', { assignmentId: id, idempotencyKey });
		});
	}

	function changedAssignment(value: string) {
		preview = null;
		result = null;
		error = '';
		retryAvailable = false;
		try {
			retryAvailable = !!value.trim() && previousActivationKey(sessionStorage, value.trim()) !== null;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Unable to read the proposal retry key';
		}
	}
</script>

<section class="glass-panel relative overflow-hidden p-6 space-y-4" aria-labelledby="navigator-mcp-heading">
	<h2 id="navigator-mcp-heading" class="text-xl font-semibold">Reviewed MCP tools</h2>
	<p class="text-sm">These tools use your signed-in identity, not the legacy actor selector. Assignment activation creates an approval request; it does not execute immediately.</p>
	<div class="flex flex-wrap gap-2">
		<button class="btn-ghost rounded-md px-3 py-2 text-sm" disabled={busy} on:click={() => void discover()}>List available tools</button>
		<button class="btn-ghost rounded-md px-3 py-2 text-sm" disabled={busy} on:click={() => void run('My MCP approval work', () => client.callTool('erp_get_my_work', {}))}>My MCP approval work</button>
	</div>
	{#if tools.length}
		<ul class="list-disc space-y-1 pl-5 text-sm">{#each tools as tool (tool.name)}<li><strong>{tool.name}</strong>: {tool.description}</li>{/each}</ul>
	{/if}
	<form class="flex flex-wrap items-end gap-2" on:submit|preventDefault={() => void run('Lookup candidates', () => client.callTool(lookupKind, { text: lookupText.trim() }))}>
		<label class="text-sm">Lookup
			<select class="block rounded-md border bg-[var(--input-bg)] px-2 py-1" bind:value={lookupKind} disabled={busy}>
				<option value="h2r_find_employee">Employee</option>
				<option value="h2r_find_position">Position</option>
				<option value="h2r_find_assignment">Assignment</option>
				<option value="h2r_find_employee_skill">Employee skill</option>
				<option value="h2r_find_employee_availability">Employee availability</option>
				<option value="h2r_find_employee_cost_rate">Employee cost rate</option>
				<option value="h2r_find_labor_rate_card">Labor rate card</option>
				<option value="h2r_find_timesheet">Timesheet</option>
				<option value="h2r_find_timesheet_import_batch">Timesheet import batch</option>
				<option value="h2r_find_timesheet_line">Timesheet line</option>
				<option value="h2r_find_credential">Credential</option>
				<option value="h2r_find_authority_rule">Authority rule</option>
				<option value="h2r_find_vendor_rate">Vendor rate</option>
				<option value="h2r_find_contractor_accrual">Contractor accrual</option>
				<option value="p2p_find_supplier">Supplier</option>
				<option value="p2p_find_requisition">Purchase requisition</option>
				<option value="p2p_find_requisition_line">Requisition line</option>
				<option value="p2p_find_purchase_order">Purchase order</option>
				<option value="p2p_find_purchase_order_line">Purchase order line</option>
				<option value="p2p_find_goods_receipt">Goods receipt</option>
				<option value="p2p_find_supplier_invoice">Supplier invoice</option>
				<option value="p2p_find_supplier_invoice_timesheet_accrual">Invoice-timesheet accrual match</option>
				<option value="p2p_find_ap_payment">AP payment</option>
				<option value="o2c_find_customer">Customer</option>
				<option value="o2c_find_contract">Contract</option>
				<option value="o2c_find_contract_version">Contract version</option>
				<option value="o2c_find_quote">Quote</option>
				<option value="o2c_find_quote_line">Quote line</option>
				<option value="o2c_find_sales_order">Sales order</option>
				<option value="o2c_find_sales_order_line">Sales-order line</option>
				<option value="o2c_find_invoice">Invoice</option>
				<option value="o2c_find_invoice_line">Invoice line</option>
				<option value="o2c_find_payment">Payment</option>
				<option value="o2c_find_shipment">Shipment</option>
				<option value="r2r_find_account_segment_value">Account segment value</option>
				<option value="r2r_find_coa_combination_rule">COA combination rule</option>
				<option value="r2r_find_coa_combination_rule_condition">COA rule condition</option>
				<option value="r2r_find_coa_segment_definition">COA segment definition</option>
				<option value="r2r_find_legal_entity">Legal entity</option>
				<option value="inv_find_sku">Inventory SKU</option>
				<option value="inv_find_organization">Inventory organization</option>
				<option value="inv_find_bin">Inventory bin</option>
				<option value="proj_find_project">Project</option>
				<option value="proj_find_wbs_element">Project WBS element</option>
			</select>
		</label>
		<label class="text-sm">{lookupKind === 'inv_find_sku' ? 'SKU code or ID' : lookupKind === 'inv_find_bin' ? 'Bin code or ID' : lookupKind === 'proj_find_wbs_element' ? 'WBS code, name or ID' : lookupKind === 'inv_find_organization' || lookupKind === 'proj_find_project' ? 'Name or ID' : 'Name'}
			<input class="block rounded-md border bg-[var(--input-bg)] px-2 py-1" bind:value={lookupText} disabled={busy} required />
		</label>
		<button class="btn-ghost rounded-md px-3 py-1 text-sm" disabled={busy || !lookupText.trim()}>Find</button>
	</form>
	<p class="ui-muted text-xs">Lookups return candidates; ambiguous names are never selected automatically.</p>
	<div class="space-y-2">
		<label for="mcp-assignment-id" class="block text-sm">Existing assignment ID</label>
		<input id="mcp-assignment-id" class="rounded-md border bg-[var(--input-bg)] px-2 py-1 text-sm" bind:value={assignmentId} on:input={(event) => changedAssignment(event.currentTarget.value)} disabled={busy} />
		<div class="flex flex-wrap gap-2">
			<button class="btn-ghost rounded-md px-3 py-1 text-sm" disabled={busy || !assignmentId.trim()} on:click={() => void run('Assignment next steps', () => client.callTool('erp_get_next_steps', { entityType: 'Assignment', entityId: assignmentId.trim() }))}>Get next steps</button>
			<button class="btn-ghost rounded-md px-3 py-1 text-sm" disabled={busy || !assignmentId.trim()} on:click={() => void previewActivation()}>Preview activation</button>
			<button class="btn-primary rounded-md px-3 py-1 text-sm" disabled={busy || preview?.availability !== 'NEEDS_APPROVAL'} on:click={() => void proposeActivation()}>Request activation approval</button>
			{#if retryAvailable}
				<button class="btn-ghost rounded-md px-3 py-1 text-sm" disabled={busy} on:click={() => void retryActivation()}>Retry previous request</button>
			{/if}
		</div>
		<p class="ui-muted text-xs">Retries for the same assignment in this tab reuse the same proposal key, including after a lost response. Keep this tab open if the outcome is unknown; a new tab may use a different key. Policy and state are checked again when requesting approval.</p>
	</div>
	{#if error}<p class="text-sm text-red-600" role="alert">{error}</p>{/if}
	{#if busy}<p class="ui-muted text-sm" role="status">Calling MCP...</p>{/if}
	{#if result}
		<div class="rounded-md border p-3 text-sm">
			<h3 class="font-semibold">{resultLabel}</h3>
			{#if result.status === 'PROPOSED'}
				<p>Approval requested. Execution is not confirmed. Check the approval request ID on the <a class="underline" href={resolve('/approvals')}>Approvals page</a>.</p>
			{/if}
			<pre class="overflow-auto whitespace-pre-wrap">{JSON.stringify(result, null, 2)}</pre>
		</div>
	{/if}
</section>
