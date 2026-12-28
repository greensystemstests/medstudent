// Regression tests for the December 2026 security review.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { createApp } from "./app.js";
import { buildFromEnv } from "./bootstrap.js";
import { connectDb, createLoginCode, migrate } from "./db.js";
import { fileKeyFromEnv } from "./fileCrypto.js";
import { createMonitor } from "./monitor.js";
import { RATE_LIMIT_SQL, rateLimit } from "./rateLimit.js";
import { createAdminSession, recoveryHash } from "./admin/store.js";
import { normalizeRecoveryCode } from "./totp.js";
import { ensureSuperAdmins } from "./admin/schema.js";
import { validEmail } from "../shared/admissions.js";
import { CONTENT_BY_KEY } from "../shared/siteContent.js";

const DB_URL = process.env.TEST_DATABASE_URL;
if (DB_URL && !new URL(DB_URL).pathname.endsWith("_test"))
  throw new Error("Refusing to run: TEST_DATABASE_URL must name a database ending in _test.");
const sha = (v) => crypto.createHash("sha256").update(v).digest("hex");
const listen = (app) => new Promise((r) => { const s = app.listen(0, () => r(s)); });
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;

test("the production migration for rate limits matches the code and locks the table down", () => {
  const sql = fs.readFileSync(new URL("../supabase/migrations/20261227000000_rate_limits.sql", import.meta.url), "utf8");
  const squash = (x) => x.replace(/\s+/g, " ").trim();
  assert.equal(squash(sql.split("-- schema:start")[1].split("-- schema:end")[0]), squash(RATE_LIMIT_SQL));
  assert.match(sql, /rate_limits enable row level security/);
  assert.match(sql, /revoke all on table public\.rate_limits from anon, authenticated/);
});

test("email addresses: only one plain address, never a name plus address or a list", () => {
  for (const ok of ["ana@example.com", "o'brien+med@sub.example.co.uk", "müller@example.de"]) assert.ok(validEmail(ok), ok);
  for (const bad of ["x1<victim@example.com>", "a@example.com,b@example.com", "a@example.com;b", '"a"@example.com', "a b@example.com", "a@@example.com", "a@example.com>", "a:b@example.com", "a@example"])
    assert.ok(!validEmail(bad), bad);
});

test("per-IP limiter: a flood of new addresses doesn't reset the ones already over the limit", () => {
  const limit = rateLimit({ windowMs: 60_000, max: 1, maxTracked: 3 });
  const hit = (ip) => {
    let status = 200;
    limit({ ip }, { status: (s) => ((status = s), { json: () => {} }) }, () => {});
    return status;
  };
  hit("old");
  hit("abuser");
  assert.equal(hit("abuser"), 429);
  hit("n1");
  hit("n2"); // pushes out "old", the oldest
  assert.equal(hit("abuser"), 429);
});

test("built-in object names are not content fields", () => {
  for (const k of ["constructor", "__proto__", "toString"]) assert.equal(CONTENT_BY_KEY[k], undefined, k);
});

test("the static host never redirects to another site", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studybg-static-"));
  fs.mkdirSync(path.join(dir, "evil.example"));
  for (const f of ["index.html", "evil.example/index.html"]) fs.writeFileSync(path.join(dir, f), "<p>page</p>");
  const s = await listen(createApp({ config: { allowedOrigins: [], staticDir: dir }, log: () => {} }));
  try {
    const r = await fetch(`${urlOf(s)}//evil.example`, { redirect: "manual" });
    assert.equal(r.status, 301);
    assert.equal(r.headers.get("location"), "/evil.example/");
    assert.equal(r.headers.get("x-frame-options"), "DENY");
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true });
  }
});

describe("security: with a database", { skip: !DB_URL && "TEST_DATABASE_URL not set" }, () => {
  let db, one, two, slow, boss;
  const servers = [];
  const secret = "a-long-test-secret-for-security-tests";
  const fileKey = fileKeyFromEnv(secret);
  const mails = [];
  const rows = async (sql, ...p) => (await db.query(sql, p)).rows;
  const call = async (url, { method = "GET", json, token } = {}) => {
    const r = await fetch(url, {
      method,
      headers: { ...(json ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: json ? JSON.stringify(json) : undefined,
    });
    return { status: r.status, headers: r.headers, body: await r.json().catch(() => ({})) };
  };
  const loose = { requestCode: 100000, verify: 100000, upload: 100000, adminAuth: 100000, clientEvents: 100000 };
  const make = async (accounts = {}, config = {}) => {
    const s = await listen(
      createApp({
        config: { allowedOrigins: [], flags: async () => ({ checkoutEnabled: false, legalApproved: false }), ...config },
        accounts: { db, fileKey, deliverCode: async (e) => mails.push(e), deliverAdminCode: async (e) => mails.push(e), rateLimits: loose, ...accounts },
        log: () => {},
      }),
    );
    servers.push(s);
    return urlOf(s);
  };
  const student = async (email) => {
    const id = (await rows("INSERT INTO users (email) VALUES ($1) RETURNING id", email))[0].id;
    const token = crypto.randomBytes(16).toString("hex");
    await db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2,now()+interval '1 day')", [sha(token), id]);
    return { id, token };
  };
  const ask = async (base, email) => {
    await db.query("UPDATE login_codes SET created_at = now() - interval '2 minutes'"); // past the 30-second wait
    return call(`${base}/api/auth/request-code`, { method: "POST", json: { email } });
  };
  const role = async (key) => (await rows("SELECT id FROM admin_roles WHERE key=$1", key))[0].id;
  const addAdmin = async (email, extra = {}) =>
    (await rows("INSERT INTO admin_users (email, role_id, totp_enrolled_at, recovery_hashes) VALUES ($1,$2,now(),$3) RETURNING id", email, await role("super_admin"), extra.recovery ?? []))[0].id;

  before(async () => {
    db = connectDb(DB_URL);
    await migrate(db);
    one = await make();
    two = await make(); // a second instance of the API, sharing only the database
    slow = await make({ adminMinAnswerMs: 300 });
  });
  beforeEach(async () => {
    mails.length = 0;
    for (const t of ["referral_payments", "referral_links", "error_events", "admin_audit", "admin_sessions", "admin_users", "email_outbox", "activity", "documents", "application_consents", "applications", "sessions", "users", "login_codes", "rate_limits"])
      await db.query(`DELETE FROM ${t}`);
    boss = await createAdminSession(db, await addAdmin("boss@example.com"), "full", null);
  });
  after(async () => {
    for (const s of servers) s.close();
    await db?.end?.();
  });

  test("sign-in codes: the cap per address holds across instances, and is stored without the address", async () => {
    for (let i = 0; i < 10; i++) assert.equal((await ask(i % 2 ? one : two, "ana@example.com")).status, 200, `request ${i + 1}`);
    for (const base of [one, two]) {
      const r = await ask(base, "ana@example.com");
      assert.equal(r.status, 429);
      assert.match(r.body.error, /try again in \d+ minutes/);
    }
    assert.equal(mails.length, 10);
    assert.equal((await ask(one, "someone-else@example.com")).status, 200);
    assert.ok((await rows("SELECT key FROM rate_limits")).every((r) => !r.key.includes("ana")));
    await db.query("UPDATE rate_limits SET window_start = window_start - interval '61 minutes'");
    assert.equal((await ask(one, "ana@example.com")).status, 200); // a new hour
  });

  test("sign-in codes: the daily cap", async () => {
    const limits = { emailPerHour: 100, emailPerDay: 3 };
    for (let i = 0; i < 4; i++) {
      await db.query("UPDATE login_codes SET created_at = now() - interval '2 minutes'");
      const r = await createLoginCode(db, "ana@example.com", limits);
      if (i < 3) assert.ok(r.code);
      else assert.ok(r.retryAfterSeconds > 80_000);
    }
  });

  test("bulk mail to strangers is capped, without locking out existing students or admins", async () => {
    const base = await make({ rateLimits: { ...loose, codes: { sitePerHour: 2 } } });
    await student("known@example.com");
    assert.equal((await ask(base, "s1@example.com")).status, 200);
    assert.equal((await ask(base, "s2@example.com")).status, 200);
    assert.equal((await ask(base, "s3@example.com")).status, 429);
    assert.equal((await ask(base, "known@example.com")).status, 200);
    await call(`${base}/api/admin/auth/request-code`, { method: "POST", json: { email: "boss@example.com" } });
    assert.deepEqual(mails, ["s1@example.com", "s2@example.com", "known@example.com", "boss@example.com"]);
  });

  test("a disguised address can't be used to mail someone around the limits", async () => {
    for (const email of ["x1<victim@example.com>", "victim@example.com,x@example.com"]) assert.equal((await ask(one, email)).status, 400, email);
    assert.equal(mails.length, 0);
  });

  test("varied junk error reports can't fill the monitoring table", async () => {
    const monitor = createMonitor(db);
    const word = (n) => String(n).replace(/\d/g, (d) => "abcdefghij"[d]);
    for (let i = 0; i < 230; i++) await monitor.record({ source: "client", kind: "js_error", message: `Problem ${word(i)} ${word(i * 7)}` });
    const n = async (s) => (await rows("SELECT count(*)::int AS n FROM error_events WHERE source=$1", s))[0].n;
    assert.equal(await n("client"), 200);
    await monitor.record({ source: "server", kind: "api_error", message: "A real server problem" });
    assert.equal(await n("server"), 1); // junk from browsers doesn't hide our own errors
  });

  test("admin sign-in takes equally long whether or not the address is an admin", async () => {
    const time = async (url, json) => {
      const t = Date.now();
      await call(`${slow}/api/admin/auth/${url}`, { method: "POST", json });
      return Date.now() - t;
    };
    for (const email of ["boss@example.com", "nobody@example.com"]) {
      assert.ok((await time("request-code", { email })) >= 295, email);
      assert.ok((await time("verify-code", { email, code: "000000" })) >= 295, email);
    }
  });

  test("recovery codes: hashed with the server key; ones saved earlier still work, once", async () => {
    const [old, fresh] = ["AAAAABBBBB", "CCCCCDDDDD"].map(normalizeRecoveryCode);
    assert.ok(old && fresh);
    const id = await addAdmin("rec@example.com", { recovery: [sha(old), recoveryHash(fileKey, fresh)] });
    for (const code of [old, fresh]) {
      const use = async () => call(`${one}/api/admin/auth/verify-totp`, { method: "POST", token: await createAdminSession(db, id, "totp", null), json: { recoveryCode: code } });
      const first = await use();
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.equal((await use()).status, 401);
    }
    assert.equal((await rows("SELECT cardinality(recovery_hashes) AS n FROM admin_users WHERE id=$1", id))[0].n, 0);
  });

  test("a deleted super admin doesn't come back at the next start", async () => {
    await ensureSuperAdmins(db, ["gone@example.com"]);
    const id = (await rows("SELECT id FROM admin_users WHERE email='gone@example.com'"))[0].id;
    const del = await call(`${one}/api/admin/team/admins/${id}`, { method: "DELETE", token: boss });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    await ensureSuperAdmins(db, ["gone@example.com", "new@example.com"]);
    assert.deepEqual((await rows("SELECT email FROM admin_users ORDER BY email")).map((r) => r.email), ["boss@example.com", "new@example.com"]);
  });

  test("in production the old one-step staff area is shut and only our own sites may call the API", async () => {
    const { token } = await student("staff@example.com");
    const env = { DATABASE_URL: DB_URL, FILE_ENCRYPTION_KEY: secret, STAFF_EMAILS: "staff@example.com", RESEND_API_KEY: "re_never_used" };
    const status = async (extra, runtime) => {
      const built = await buildFromEnv({ ...env, ...extra }, { runtime, runMigrations: false });
      const s = await listen(built.app);
      try {
        const cors = await fetch(`${urlOf(s)}/api/health`, { headers: { origin: "http://localhost:3000" } });
        return [(await call(`${urlOf(s)}/api/staff/applications`, { token })).status, cors.headers.get("access-control-allow-origin")];
      } finally {
        s.close();
        await built.db.end();
      }
    };
    assert.deepEqual(await status({}, "edge"), [403, null]);
    assert.deepEqual(await status({ NODE_ENV: "production" }), [403, null]);
    assert.equal((await status({ ALLOW_STAFF_WITHOUT_2FA: "true" }, "edge"))[0], 200);
    assert.deepEqual(await status({}), [200, "http://localhost:3000"]); // local development is unchanged
  });

  test("paying an affiliate twice at the same moment pays once", async () => {
    const src = (await rows("SELECT id FROM referral_sources LIMIT 1"))[0].id;
    const link = (await rows("INSERT INTO referral_links (code, name, source_id, commission_cents, destination, created_by) VALUES ('race-test','Race',$1,2000,'/','x') RETURNING id", src))[0].id;
    await db.query("INSERT INTO referral_payments (link_id, kind, amount_cents, note, created_by) VALUES ($1,'adjustment',2000,'owed','x')", [link]);
    const pay = () => call(`${one}/api/admin/affiliates/links/${link}/payments`, { method: "POST", token: boss, json: { kind: "payout", amountEur: 20 } });
    // Hold up the writing for a moment, so all three requests are certain to be in progress together.
    const gate = connectDb(DB_URL);
    const hold = await gate.connect();
    await hold.query("BEGIN");
    await hold.query("LOCK TABLE referral_payments IN SHARE MODE"); // reading goes on, inserting waits
    const pending = Promise.all([pay(), pay(), pay()]);
    await new Promise((r) => setTimeout(r, 400));
    await hold.query("COMMIT");
    hold.release();
    await gate.end();
    assert.deepEqual((await pending).map((r) => r.status).sort(), [200, 409, 409]);
  });

  test("odd input gets a plain answer, never a server error", async () => {
    const { token } = await student("odd@example.com");
    for (const q of ["students?page=1.5&pageSize=7.5", "students?page=1e30", "audit?limit=2.5&before=1.5", "audit?before=1e30", "monitoring/errors?window=constructor", "monitoring/flow?window=__proto__"])
      assert.equal((await call(`${one}/api/admin/${q}`, { token: boss })).status, 200, q);
    assert.ok((await call(`${one}/api/admin/content/constructor`, { method: "PUT", token: boss, json: { value: "x" } })).status === 404);
    const staffed = await make({}, { staffEmails: ["odd@example.com"] });
    assert.equal((await call(`${staffed}/api/staff/documents/not-an-id/file`, { token })).status, 404);
    assert.equal((await call(`${staffed}/api/staff/documents/not-an-id/review`, { method: "POST", token, json: { status: "accepted" } })).status, 404);
    const up = await fetch(`${one}/api/me/documents?category=constructor&filename=a.pdf`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/pdf" }, body: "%PDF-1.4" });
    assert.equal(up.status, 400, await up.text());
  });

  test("one account can't create applications without end", async () => {
    const { id, token } = await student("many@example.com");
    await db.query("INSERT INTO applications (id, user_id, form, current_step) SELECT 'app-many-' || lpad(i::text, 8, '0'), $1, '{}', 1 FROM generate_series(1,50) i", [id]);
    const r = await call(`${one}/api/applications/app-one-more-00000001`, { method: "POST", token, json: { form: { email: "many@example.com" }, currentStep: 1 } });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /maximum number/);
  });

  test("API answers can't be framed or run anything", async () => {
    const r = await call(`${one}/api/health`);
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'");
  });
});
