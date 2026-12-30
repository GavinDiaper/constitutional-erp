CREATE TABLE mcp_requisition_line_mutation (
  requester_id TEXT NOT NULL REFERENCES h2r_employee(employee_id),
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('update', 'remove')),
  requisition_id TEXT NOT NULL REFERENCES p2p_requisition(requisition_id),
  requisition_line_id TEXT NOT NULL,
  result_version INTEGER NOT NULL,
  result_total REAL NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (requester_id, idempotency_key)
);
