CREATE TABLE mcp_approved_execution (
  approval_request_id TEXT PRIMARY KEY,
  proposal_hash TEXT NOT NULL,
  handoff_hash TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  approver_id TEXT NOT NULL,
  executed_at TEXT NOT NULL
);
