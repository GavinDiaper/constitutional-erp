ALTER TABLE navigator_mcp_approval_outbox ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE navigator_mcp_approval_outbox ADD COLUMN next_attempt_at TEXT;
ALTER TABLE navigator_mcp_approval_outbox ADD COLUMN lease_token TEXT;
ALTER TABLE navigator_mcp_approval_outbox ADD COLUMN lease_until TEXT;

CREATE INDEX idx_nav_mcp_outbox_delivery
  ON navigator_mcp_approval_outbox(delivered_at, next_attempt_at, lease_until, created_at);
