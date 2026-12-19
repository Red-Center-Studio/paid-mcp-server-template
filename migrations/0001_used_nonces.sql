-- Optional: replay protection that survives restarts and is shared by every Worker instance.
-- Without it the server keeps used payment nonces in memory, which is fine to start with:
-- a replayed payment cannot settle twice on-chain, so the caller never gets a second result for free.
CREATE TABLE IF NOT EXISTS used_nonces (
  nonce TEXT PRIMARY KEY,
  rail TEXT NOT NULL,
  wallet_or_payer TEXT NOT NULL,
  route_pattern TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_used_nonces_expires ON used_nonces(expires_at);
