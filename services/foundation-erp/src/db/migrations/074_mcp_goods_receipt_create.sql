CREATE TABLE mcp_goods_receipt_create (
  requester_id TEXT NOT NULL REFERENCES h2r_employee(employee_id),
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  po_id TEXT NOT NULL REFERENCES p2p_purchase_order(po_id),
  receipt_id TEXT NOT NULL UNIQUE REFERENCES p2p_goods_receipt(receipt_id),
  po_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (requester_id, idempotency_key)
);
