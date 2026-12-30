CREATE TABLE mcp_supplier_invoice_create (
  requester_id TEXT NOT NULL REFERENCES h2r_employee(employee_id),
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  receipt_id TEXT NOT NULL UNIQUE REFERENCES p2p_goods_receipt(receipt_id),
  supplier_invoice_id TEXT NOT NULL UNIQUE REFERENCES p2p_supplier_invoice(supplier_invoice_id),
  receipt_version INTEGER NOT NULL,
  po_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (requester_id, idempotency_key)
);
