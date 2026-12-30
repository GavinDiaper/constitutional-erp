CREATE TABLE mcp_supplier_invoice_validate (
  requester_id TEXT NOT NULL REFERENCES h2r_employee(employee_id),
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  supplier_invoice_id TEXT NOT NULL UNIQUE REFERENCES p2p_supplier_invoice(supplier_invoice_id),
  result_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (requester_id, idempotency_key)
);
