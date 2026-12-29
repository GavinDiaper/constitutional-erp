CREATE TABLE mcp_requisition_creation (
  requester_id TEXT NOT NULL REFERENCES h2r_employee(employee_id),
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  requisition_id TEXT NOT NULL UNIQUE REFERENCES p2p_requisition(requisition_id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (requester_id, idempotency_key)
);
