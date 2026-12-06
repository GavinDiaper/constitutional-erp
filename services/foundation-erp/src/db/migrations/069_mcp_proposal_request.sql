CREATE TABLE mcp_proposal_request (
  requester_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  request_json TEXT NOT NULL,
  approval_request_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (requester_id, idempotency_key)
);
CREATE UNIQUE INDEX idx_mcp_proposal_approval ON mcp_proposal_request(approval_request_id)
  WHERE approval_request_id IS NOT NULL;
