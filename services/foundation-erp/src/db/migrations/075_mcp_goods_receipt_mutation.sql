CREATE TABLE mcp_goods_receipt_mutation (
  requester_id TEXT NOT NULL REFERENCES h2r_employee(employee_id),
  idempotency_key TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('receive', 'accept')),
  receipt_id TEXT NOT NULL REFERENCES p2p_goods_receipt(receipt_id),
  po_id TEXT NOT NULL REFERENCES p2p_purchase_order(po_id),
  receipt_version INTEGER NOT NULL,
  po_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (requester_id, idempotency_key)
);
