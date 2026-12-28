-- Shared rate-limit counters: the API runs as many short-lived instances, so limits kept in memory don't hold.
-- Same security model as before: RLS on, no policies, public API roles revoked.
-- schema:start
  CREATE TABLE IF NOT EXISTS rate_limits (
    key          text PRIMARY KEY,
    window_start timestamptz NOT NULL DEFAULT now(),
    count        int NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS rate_limits_window_idx ON rate_limits(window_start);
-- schema:end
alter table public.rate_limits enable row level security;
revoke all on table public.rate_limits from anon, authenticated;
