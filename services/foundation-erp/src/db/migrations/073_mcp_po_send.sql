CREATE TABLE mcp_po_send (
  requester_id TEXT NOT NULL REFERENCES h2r_employee(employee_id),
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  po_id TEXT NOT NULL UNIQUE REFERENCES p2p_purchase_order(po_id),
  result_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (requester_id, idempotency_key)
);
