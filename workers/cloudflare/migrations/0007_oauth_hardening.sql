-- Harden openai_oauth_connections for composite (user_id, client_id) PK and encrypted id_token retention.
-- Additive and non-destructive: preserves all existing rows from 0005/0006.

CREATE TABLE openai_oauth_connections_new (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  ext_agent_host_id TEXT NOT NULL DEFAULT '',
  account_email TEXT NOT NULL DEFAULT '',
  account_sub TEXT NOT NULL DEFAULT '',
  granted_scopes TEXT NOT NULL DEFAULT '',
  token_ciphertext TEXT NOT NULL,
  id_token_ciphertext TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, client_id)
);

INSERT INTO openai_oauth_connections_new (
  user_id, client_id, ext_agent_host_id, account_email, account_sub,
  granted_scopes, token_ciphertext, id_token_ciphertext, expires_at, updated_at
)
SELECT
  user_id, client_id, ext_agent_host_id, account_email, account_sub,
  granted_scopes, token_ciphertext, '', expires_at, updated_at
FROM openai_oauth_connections;

DROP TABLE openai_oauth_connections;
ALTER TABLE openai_oauth_connections_new RENAME TO openai_oauth_connections;

CREATE INDEX IF NOT EXISTS openai_oauth_connections_user_updated_idx
  ON openai_oauth_connections(user_id, updated_at DESC);
