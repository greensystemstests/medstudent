import crypto from "node:crypto";
import { Buffer } from "node:buffer";
import pg from "pg";
import { migrateAdmin } from "./admin/schema.js";
import { attachReferral } from "./referrals.js";
import { RATE_LIMIT_SQL, cleanRateLimits, overLimit } from "./rateLimit.js";

/**
 * Neon's pooled endpoint (host contains "-pooler") runs PgBouncer in transaction mode. Checkout and
 * invoice sending use session-level advisory locks (pg_advisory_lock), which a transaction pooler can
 * release on a different backend than the one that took them. Refuse it at startup rather than
 * race silently: use Neon's direct (non-pooled) connection string.
 */
export function assertDirectConnection(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    return; // not a URL form we can inspect; let pg report any real problem
  }
  if (/-pooler(\.|$)/.test(host))
    throw new Error(
      "DATABASE_URL points at Neon's pooled endpoint (host contains '-pooler'). " +
        "Use the direct connection string instead (turn off 'Connection pooling' in the Neon connect dialog); " +
        "session-level advisory locks are not safe through a transaction pooler.",
    );
}

/**
 * TLS settings for a hosted database. Neon's certificates are publicly trusted, so they are always
 * checked: without that, anyone on the network path could pose as the database and read the
 * credentials. Supabase and Render sign with their own CA; set DATABASE_CA_CERT to that
 * certificate (PEM) to have it checked there too.
 */
export function tlsOptions(url, ca = process.env.DATABASE_CA_CERT) {
  // Hosted Postgres (Supabase, Neon, Render) requires TLS; local and Render-internal connections don't.
  if (!/sslmode=require|\.render\.com|\.neon\.tech|\.supabase\.(co|com)/.test(url)) return false;
  if (ca) return { ca: ca.replace(/\\n/g, "\n"), rejectUnauthorized: true };
  return { rejectUnauthorized: /\.neon\.tech(?=[:/?]|$)/.test(url) };
}

/**
 * @param {string | undefined} url  DATABASE_URL (Neon or Render Postgres). null when unset, so the API
 *   still runs (payments work) and account features answer 503 until it's configured.
 */
export function connectDb(url) {
  if (!url) return null;
  assertDirectConnection(url);
  const pool = new pg.Pool({
    connectionString: url,
    max: 4,
    ssl: tlsOptions(url),
  });
  // Managed Postgres drops idle connections (Neon suspends idle compute; providers restart for
  // maintenance). Without a listener node-postgres rethrows that as an uncaught exception and the
  // process dies; the pool simply opens a fresh connection on the next query.
  pool.on("error", (err) =>
    console.error("Postgres idle connection error:", err.message),
  );
  return pool;
}

/**
 * Reads the go-live switches from the app_settings table, cached for a few seconds. A database
 * value wins; the environment value is only the fallback when the table or key is missing. Any
 * failure reads as "off", so a database hiccup can never switch payments on.
 */
export function loadFlags(db, fallback, ttlMs = 10_000) {
  let cached = null;
  let at = 0;
  return async () => {
    if (cached && Date.now() - at < ttlMs) return cached;
    if (!db) return fallback;
    try {
      const { rows } = await db.query(
        "SELECT key, value FROM app_settings WHERE key IN ('checkout_enabled','legal_approved')",
      );
      const get = (key, fb) => {
        const row = rows.find((r) => r.key === key);
        return row ? row.value === "true" : fb;
      };
      cached = {
        checkoutEnabled: get("checkout_enabled", fallback.checkoutEnabled),
        legalApproved: get("legal_approved", fallback.legalApproved),
      };
      at = Date.now();
      return cached;
    } catch {
      return { checkoutEnabled: false, legalApproved: false };
    }
  };
}

export async function migrate(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email         text NOT NULL UNIQUE,
      full_name     text,
      created_at    timestamptz NOT NULL DEFAULT now(),
      last_login_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS login_codes (
      email      text PRIMARY KEY,
      code_hash  text NOT NULL,
      attempts   int NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash text PRIMARY KEY,
      user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
    CREATE TABLE IF NOT EXISTS documents (
      id         uuid PRIMARY KEY,
      user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      category   text NOT NULL,
      filename   text NOT NULL,
      mime_type  text NOT NULL,
      size_bytes int NOT NULL,
      status     text NOT NULL DEFAULT 'received',
      key_id     text NOT NULL,
      iv         bytea NOT NULL,
      auth_tag   bytea NOT NULL,
      content    bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS documents_user_idx ON documents(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS activity (
      id         bigserial PRIMARY KEY,
      user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type       text NOT NULL,
      detail     text NOT NULL DEFAULT '',
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS activity_user_idx ON activity(user_id, created_at DESC);
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS review_note text NOT NULL DEFAULT '';
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
    CREATE TABLE IF NOT EXISTS applications (
      id text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id),
      form jsonb NOT NULL, current_step int NOT NULL DEFAULT 1, version int NOT NULL DEFAULT 1,
      status text NOT NULL DEFAULT 'draft', payment_intent_id text UNIQUE,
      checkout_attempt int NOT NULL DEFAULT 0, checkout_started_at timestamptz,
      submitted_at timestamptz, paid_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS applications_user_idx ON applications(user_id, updated_at DESC);
    ALTER TABLE applications ADD COLUMN IF NOT EXISTS checkout_session_id text UNIQUE;
    CREATE TABLE IF NOT EXISTS application_consents (
      id bigserial PRIMARY KEY, application_id text NOT NULL REFERENCES applications(id),
      user_id uuid NOT NULL REFERENCES users(id), policy_version text NOT NULL,
      application_version int NOT NULL, form_snapshot jsonb NOT NULL, accepted_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(application_id, policy_version, application_version)
    );
    CREATE TABLE IF NOT EXISTS invoice_counter (id int PRIMARY KEY CHECK(id=1), last_number bigint NOT NULL);
    CREATE TABLE IF NOT EXISTS invoices (
      payment_intent_id text PRIMARY KEY, invoice_number bigint UNIQUE NOT NULL,
      issued_at timestamptz NOT NULL, buyer_email text NOT NULL, payload jsonb NOT NULL, pdf bytea,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS email_outbox (
      id text PRIMARY KEY, kind text NOT NULL, payload jsonb NOT NULL,
      state text NOT NULL DEFAULT 'pending', attempts int NOT NULL DEFAULT 0,
      first_attempt_at timestamptz, next_attempt_at timestamptz NOT NULL DEFAULT now(),
      provider_id text, last_error text, created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS app_settings (
      key text PRIMARY KEY, value text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS staff_audit (
      id bigserial PRIMARY KEY, actor_id uuid NOT NULL REFERENCES users(id),
      subject_user_id uuid REFERENCES users(id), action text NOT NULL, detail jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  await db.query(RATE_LIMIT_SQL);
  await migrateAdmin(db);
}

export const sha256 = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

function sameHash(a, b) {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const LOGIN_CODE_TTL_MIN = 10;
const LOGIN_CODE_MAX_ATTEMPTS = 5;
const LOGIN_CODE_RESEND_SECONDS = 30;
const SESSION_TTL_DAYS = 30;
/** Counted in the database, so they hold however many instances of the API are running. */
export const LOGIN_CODE_LIMITS = { emailPerHour: 10, emailPerDay: 30, sitePerHour: 300 };

/**
 * Creates (or replaces) the one-time sign-in code for an email. Each code allows five guesses, so the cap
 * on codes per address is also what makes guessing hopeless. `sitePerHour` stops the form being used
 * to send mail to strangers in bulk (null turns it off); it covers only addresses that have never signed in, so nobody can use it
 * up to lock existing students out.
 * @returns {Promise<{ code: string } | { retryAfterSeconds: number }>}
 */
export async function createLoginCode(db, email, limits = {}) {
  const { emailPerHour, emailPerDay, sitePerHour } = { ...LOGIN_CODE_LIMITS, ...limits };
  return transaction(db, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      "login:" + email,
    ]);
    const { rows } = await db.query(
      `SELECT extract(epoch FROM now() - created_at) AS age FROM login_codes WHERE email = $1`,
      [email],
    );
    if (rows[0] && Number(rows[0].age) < LOGIN_CODE_RESEND_SECONDS) {
      return {
        retryAfterSeconds: Math.ceil(
          LOGIN_CODE_RESEND_SECONDS - Number(rows[0].age),
        ),
      };
    }
    const newAddressLimit = async () => {
      if (sitePerHour === null) return 0;
      const known = await db.query("SELECT 1 FROM users WHERE email = $1", [email]);
      return known.rows.length ? 0 : overLimit(db, "code-site", "new", sitePerHour, 3600);
    };
    const wait =
      (await overLimit(db, "code-hour", email, emailPerHour, 3600)) ||
      (await overLimit(db, "code-day", email, emailPerDay, 86_400)) ||
      (await newAddressLimit());
    if (wait) return { retryAfterSeconds: wait };
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    await db.query(
      `INSERT INTO login_codes (email, code_hash, attempts, created_at, expires_at)
     VALUES ($1, $2, 0, now(), now() + make_interval(mins => $3))
     ON CONFLICT (email) DO UPDATE
       SET code_hash = EXCLUDED.code_hash, attempts = 0, created_at = now(), expires_at = EXCLUDED.expires_at`,
      [email, sha256(code), LOGIN_CODE_TTL_MIN],
    );
    return { code };
  });
}

/**
 * Checks a one-time code for a key (an email, or a prefixed key for another sign-in flow). Counts the
 * attempt, refuses after too many, and consumes the code on success. Runs inside a transaction.
 * @returns {Promise<{ ok: true } | { error: string }>}
 */
async function consumeCodeInTx(db, key, code) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["login:" + key]);
  const { rows } = await db.query(
    `UPDATE login_codes SET attempts = attempts + 1
     WHERE email = $1 AND expires_at > now()
     RETURNING code_hash, attempts`,
    [key],
  );
  const entry = rows[0];
  if (!entry) return { error: "This code has expired. Please request a new one." };
  if (entry.attempts > LOGIN_CODE_MAX_ATTEMPTS) {
    await db.query(`DELETE FROM login_codes WHERE email = $1`, [key]);
    return { error: "Too many attempts. Please request a new code." };
  }
  if (!/^\d{6}$/.test(code) || !sameHash(entry.code_hash, sha256(code))) {
    return { error: "That code is not correct. Please check the email and try again." };
  }
  await db.query(`DELETE FROM login_codes WHERE email = $1`, [key]);
  return { ok: true };
}

/** Code check without creating a user (used by the admin sign-in). */
export const consumeLoginCode = (db, key, code) => transaction(db, (c) => consumeCodeInTx(c, key, code));

/**
 * Checks a sign-in code; on success consumes it, creates the user if new, and opens a session.
 * @returns {Promise<{ token: string, user: object, isNewUser: boolean } | { error: string }>}
 */
export async function verifyLoginCode(db, email, code, meta = {}) {
  return transaction(db, async (db) => {
    const checked = await consumeCodeInTx(db, email, code);
    if (checked.error) return checked;

    const inserted = await db.query(
      `INSERT INTO users (email, last_login_at, signup_source, signup_country) VALUES ($1, now(), $2, $3)
     ON CONFLICT (email) DO UPDATE SET last_login_at = now()
     RETURNING id, email, full_name, created_at, (xmax = 0) AS is_new`,
      [email, meta.source ?? null, meta.country ?? null],
    );
    const user = inserted.rows[0];
    // A new account that arrived through a referral link is tied to it (never able to fail the sign-up).
    if (user.is_new && meta.source?.ref) await attachReferral(db, user.id, meta.source);

    const token = crypto.randomBytes(32).toString("base64url");
    await db.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))`,
      [sha256(token), user.id, SESSION_TTL_DAYS],
    );
    // Housekeeping, cheap enough to do on each sign-in.
    await db.query(`DELETE FROM sessions WHERE expires_at < now()`);
    await db.query(
      `DELETE FROM login_codes WHERE expires_at < now() - interval '1 day'`,
    );
    await cleanRateLimits(db);

    const { is_new: isNewUser, ...publicUser } = user;
    return { token, user: publicUser, isNewUser };
  });
}

export async function userForToken(db, token) {
  if (!token || token.length > 100) return null;
  const { rows } = await db.query(
    `SELECT u.id, u.email, u.full_name, u.created_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [sha256(token)],
  );
  return rows[0] || null;
}

export async function deleteSession(db, token) {
  await db.query(`DELETE FROM sessions WHERE token_hash = $1`, [sha256(token)]);
}

export async function setFullNameIfMissing(db, userId, fullName) {
  if (!fullName) return;
  await db.query(
    `UPDATE users SET full_name = $2 WHERE id = $1 AND full_name IS NULL`,
    [userId, fullName.slice(0, 120)],
  );
}

export async function logActivity(db, userId, type, detail = "") {
  await db.query(
    `INSERT INTO activity (user_id, type, detail) VALUES ($1, $2, $3)`,
    [userId, type, detail.slice(0, 300)],
  );
}

export async function listActivity(db, userId, limit = 50) {
  const { rows } = await db.query(
    `SELECT id::text, type, detail, created_at FROM activity WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
    [userId, limit],
  );
  return rows;
}

const DOCUMENT_COLUMNS = `id, category, filename, mime_type, size_bytes, status, review_note, reviewed_at, created_at`;

export async function documentUsage(db, userId) {
  const { rows } = await db.query(
    `SELECT count(*)::int AS count, coalesce(sum(size_bytes), 0)::bigint AS bytes FROM documents WHERE user_id = $1`,
    [userId],
  );
  return { count: rows[0].count, bytes: Number(rows[0].bytes) };
}

export async function insertDocument(db, doc) {
  const { rows } = await db.query(
    `INSERT INTO documents (id, user_id, category, filename, mime_type, size_bytes, key_id, iv, auth_tag, content)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING ${DOCUMENT_COLUMNS}`,
    [
      doc.id,
      doc.userId,
      doc.category,
      doc.filename,
      doc.mimeType,
      doc.sizeBytes,
      doc.keyId,
      doc.iv,
      doc.authTag,
      doc.content,
    ],
  );
  return rows[0];
}

export async function listDocuments(db, userId) {
  const { rows } = await db.query(
    `SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE user_id = $1 ORDER BY created_at DESC`,
    [userId],
  );
  return rows;
}

/** Includes the encrypted content. Scoped to the owner: another user's id returns null. */
export async function getDocumentWithContent(db, userId, documentId) {
  const { rows } = await db.query(
    `SELECT ${DOCUMENT_COLUMNS}, user_id, key_id, iv, auth_tag, content FROM documents WHERE id = $1 AND user_id = $2`,
    [documentId, userId],
  );
  return rows[0] || null;
}

export async function deleteDocument(db, userId, documentId) {
  const { rows } = await db.query(
    `DELETE FROM documents WHERE id = $1 AND user_id = $2 RETURNING ${DOCUMENT_COLUMNS}`,
    [documentId, userId],
  );
  return rows[0] || null;
}

export async function transaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** `activityDetail` is what the owner sees in their activity log, e.g. "Passport: scan.pdf". */
export async function insertDocumentWithinQuota(db, doc, limits, activityDetail = doc.filename) {
  return transaction(db, async (client) => {
    await client.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [
      doc.userId,
    ]);
    const usage = await documentUsage(client, doc.userId);
    if (
      usage.count >= limits.count ||
      usage.bytes + doc.sizeBytes > limits.bytes
    ) {
      throw Object.assign(
        new Error(
          "Document storage limit reached. Delete a document before uploading another.",
        ),
        { status: 409 },
      );
    }
    const saved = await insertDocument(client, doc);
    await logActivity(client, doc.userId, "document_uploaded", activityDetail);
    return saved;
  });
}
