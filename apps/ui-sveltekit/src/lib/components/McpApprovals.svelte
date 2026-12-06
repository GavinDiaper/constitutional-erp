<script lang="ts">
	import { onMount } from 'svelte';
	import {
		decideMcpApproval,
		getMcpApproval,
		getMcpApprovalStatus,
		listMcpApprovals,
		type McpApprovalDetail,
		type McpApprovalStatus,
		type McpApprovalSummary
	} from '$lib/api/mcpApprovals';

	let approvals: McpApprovalSummary[] = [];
	let nextCursor: string | null = null;
	let detail: McpApprovalDetail | null = null;
	let loading = false;
	let detailLoading = false;
	let deciding = false;
	let error = '';
	let notice = '';
	let statusId = '';
	let status: McpApprovalStatus | null = null;
	let statusLoading = false;
	let statusError = '';
	let detailVersion = 0;

	async function load(cursor?: string) {
		loading = true;
		error = '';
		if (!cursor) {
			detailVersion++;
			detail = null;
			detailLoading = false;
		}
		try {
			const result = await listMcpApprovals(cursor);
			approvals = cursor ? [...approvals, ...result.approvals] : result.approvals;
			nextCursor = result.nextCursor;
		} catch (cause) {
			if (!cursor) {
				approvals = [];
				nextCursor = null;
			}
			error = cause instanceof Error ? cause.message : 'Unable to load MCP approvals';
		} finally {
			loading = false;
		}
	}

	async function inspect(id: string) {
		const version = ++detailVersion;
		detail = null;
		detailLoading = true;
		error = '';
		notice = '';
		try {
			const result = await getMcpApproval(id);
			if (version === detailVersion) detail = result;
		} catch (cause) {
			if (version === detailVersion) error = cause instanceof Error ? cause.message : 'Unable to load proposal';
		} finally {
			if (version === detailVersion) detailLoading = false;
		}
	}

	async function decide(decision: 'approve' | 'reject') {
		if (!detail || deciding) return;
		const id = detail.approvalRequestId;
		deciding = true;
		error = '';
		notice = '';
		try {
			await decideMcpApproval(id, decision);
			detailVersion++;
			detail = null;
			notice = decision === 'approve'
				? `Approval ${id} recorded. Execution is pending confirmation.`
				: `Approval ${id} rejected.`;
			await load();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Unable to record decision';
		} finally {
			deciding = false;
		}
	}

	async function checkStatus() {
		if (statusLoading) return;
		status = null;
		statusError = '';
		statusLoading = true;
		try {
			status = await getMcpApprovalStatus(statusId.trim());
		} catch (cause) {
			statusError = cause instanceof Error ? cause.message : 'Unable to load request status';
		} finally {
			statusLoading = false;
		}
	}

	onMount(() => { void load(); });
</script>

<section class="space-y-4 border-t pt-4" aria-labelledby="mcp-approvals-heading">
	<div class="flex items-center justify-between">
		<div>
			<h2 id="mcp-approvals-heading" class="text-lg font-semibold">MCP approvals</h2>
			<p class="ui-muted text-sm">Assigned proposals for your signed-in identity. Review the proposal before deciding.</p>
		</div>
		<button class="btn-ghost rounded-md px-2 py-1 text-xs" disabled={loading || deciding} on:click={() => void load()}>Refresh</button>
	</div>
	{#if error}<p class="text-sm text-red-600" role="alert">{error}</p>{/if}
	{#if notice}<p class="text-sm text-green-600" role="status">{notice}</p>{/if}
	{#if loading}<p class="ui-muted text-sm">Loading MCP approvals...</p>{/if}
	{#if !loading && approvals.length === 0 && !error}<p class="ui-muted text-sm">No MCP approvals are assigned to you.</p>{/if}
	<div class="space-y-2">
		{#each approvals as approval (approval.approvalRequestId)}
			<div class="flex items-center justify-between rounded-md border p-3 text-sm">
				<div>
					<strong>{approval.toolName}</strong> · {approval.entityType} {approval.entityId ?? ''}
					<span class="ui-muted"> · {approval.domain} · requested by {approval.requesterId} · tier {approval.requiredTier}+ · {approval.riskLevel} risk</span>
				</div>
				<button class="btn-ghost rounded-md px-2 py-1 text-xs" disabled={deciding} on:click={() => void inspect(approval.approvalRequestId)}>Review</button>
			</div>
		{/each}
	</div>
	{#if nextCursor}
		<button class="btn-ghost rounded-md px-2 py-1 text-xs" disabled={loading} on:click={() => void load(nextCursor ?? undefined)}>Load more</button>
	{/if}
	{#if detailLoading}<p class="ui-muted text-sm">Loading proposal...</p>{/if}
	{#if detail}
		<div class="space-y-3 rounded-md border p-3 text-sm">
			<h3 class="font-semibold">Proposal {detail.approvalRequestId}</h3>
			<p>Requested by {detail.proposal.requesterId} · tier {detail.requiredTier}+ · {detail.proposal.riskLevel} risk</p>
			<p>Action: {detail.proposal.toolName} · {detail.proposal.entityType} {detail.proposal.entityId ?? ''}</p>
			<h4 class="font-semibold">Proposed input</h4>
			<pre class="overflow-auto whitespace-pre-wrap">{JSON.stringify(detail.proposal.input, null, 2)}</pre>
			<h4 class="font-semibold">Server-derived context</h4>
			<pre class="overflow-auto whitespace-pre-wrap">{JSON.stringify(detail.proposal.context, null, 2)}</pre>
			<h4 class="font-semibold">Policy decision</h4>
			<pre class="overflow-auto whitespace-pre-wrap">{JSON.stringify(detail.proposal.decisionSnapshot, null, 2)}</pre>
			{#if detail.reasons.length}
				<ul class="list-disc pl-5">{#each detail.reasons as reason}<li>{reason}</li>{/each}</ul>
			{/if}
			<p class="ui-muted">Approval schedules delivery; it does not confirm execution.</p>
			<div class="flex gap-2">
				<button class="btn-primary rounded-md px-2 py-1 text-xs" disabled={deciding} on:click={() => void decide('approve')}>Approve</button>
				<button class="btn-ghost rounded-md px-2 py-1 text-xs" disabled={deciding} on:click={() => void decide('reject')}>Reject</button>
			</div>
		</div>
	{/if}
	<form class="space-y-2 rounded-md border p-3 text-sm" on:submit|preventDefault={() => void checkStatus()}>
		<h3 class="font-semibold">Check your request</h3>
		<label for="mcp-request-id">Approval request ID</label>
		<div class="flex gap-2">
			<input id="mcp-request-id" class="min-w-0 flex-1 rounded-md border px-2 py-1" bind:value={statusId} required />
			<button class="btn-ghost rounded-md px-2 py-1 text-xs" disabled={statusLoading}>Check status</button>
		</div>
		{#if statusError}<p class="text-red-600" role="alert">{statusError}</p>{/if}
		{#if status}
			<p>Request: {status.approvalRequestId}</p>
			<p>Approval: <strong>{status.status}</strong> · Delivery: <strong>{status.executionStatus}</strong></p>
			{#if status.executionStatus === 'CONFIRMED'}
				<p>Navigator recorded Foundation's execution acknowledgement.</p>
			{:else if status.status === 'APPROVED'}
				<p>Execution is not confirmed. It may already have occurred if the acknowledgement was lost.</p>
			{/if}
		{/if}
	</form>
</section>
