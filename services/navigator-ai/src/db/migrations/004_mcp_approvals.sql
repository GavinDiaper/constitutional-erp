CREATE TABLE navigator_mcp_approval (
  approval_request_id TEXT PRIMARY KEY REFERENCES navigator_approval_request(approval_request_id),
  requester_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  proposal_json TEXT NOT NULL,
  proposal_hash TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  UNIQUE (requester_id, idempotency_key)
);

CREATE TABLE navigator_mcp_approval_assignment (
  approval_request_id TEXT NOT NULL REFERENCES navigator_mcp_approval(approval_request_id),
  approver_id TEXT NOT NULL,
  PRIMARY KEY (approval_request_id, approver_id)
);

CREATE INDEX idx_nav_mcp_approval_assignment_actor
  ON navigator_mcp_approval_assignment(approver_id, approval_request_id);

CREATE TABLE navigator_mcp_approval_outbox (
  approval_request_id TEXT PRIMARY KEY REFERENCES navigator_mcp_approval(approval_request_id),
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  last_error TEXT
);
