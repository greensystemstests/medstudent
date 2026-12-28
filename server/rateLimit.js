import crypto from "node:crypto";

/**
 * Small fixed-window rate limiter, per client IP. Enough to stop a runaway client loop. It counts in this
 * process's memory only: on a platform that runs many short-lived instances it slows nobody down who really
 * wants to get through, so anything security-relevant must use overLimit() below, which counts in the database.
 */
export function rateLimit({ windowMs, max, maxTracked = 10_000 }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const entry = hits.get(req.ip);
    if (!entry || now - entry.start > windowMs) {
      hits.delete(req.ip); // re-insert at the end, so the map stays ordered oldest first
      hits.set(req.ip, { start: now, count: 1 });
    } else if (++entry.count > max) {
      return res.status(429).json({ error: 'Too many requests, please wait a minute and try again.' });
    }
    // Drop only the oldest entries: a flood of new addresses must not wipe everyone's counters at once.
    while (hits.size > maxTracked) hits.delete(hits.keys().next().value);
    next();
  };
}

/** Shared counters, so a limit holds across every instance of the API. Also in supabase/migrations/…_rate_limits.sql. */
export const RATE_LIMIT_SQL = `
  CREATE TABLE IF NOT EXISTS rate_limits (
    key          text PRIMARY KEY,
    window_start timestamptz NOT NULL DEFAULT now(),
    count        int NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS rate_limits_window_idx ON rate_limits(window_start);
`;

/**
 * Counts one use of `name` for `subject` in a fixed window and says whether that is over the limit.
 * The subject (an email address) is stored only as a hash.
 * @returns {Promise<number>} 0 when allowed, otherwise the seconds until the window ends
 */
export async function overLimit(db, name, subject, max, windowSeconds) {
  const key = `${name}:${crypto.createHash("sha256").update(String(subject)).digest("hex")}`;
  const { rows } = await db.query(
    `INSERT INTO rate_limits AS r (key, window_start, count) VALUES ($1, now(), 1)
     ON CONFLICT (key) DO UPDATE SET
       count = CASE WHEN r.window_start <= now() - make_interval(secs => $2) THEN 1 ELSE least(r.count, 1000000) + 1 END,
       window_start = CASE WHEN r.window_start <= now() - make_interval(secs => $2) THEN now() ELSE r.window_start END
     RETURNING count, ceil(extract(epoch FROM window_start + make_interval(secs => $2) - now()))::int AS retry`,
    [key, windowSeconds],
  );
  return rows[0].count > max ? Math.max(1, rows[0].retry) : 0;
}

export const cleanRateLimits = (db) => db.query("DELETE FROM rate_limits WHERE window_start < now() - interval '2 days'");
