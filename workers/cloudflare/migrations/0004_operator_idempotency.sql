-- Idempotency keys for operator REST mutations (e.g. POST /api/v1/operator/sales).
CREATE TABLE IF NOT EXISTS idempotency_keys (
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  operation TEXT NOT NULL,
  key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, operation, key)
);
