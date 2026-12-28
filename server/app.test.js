import assert from "node:assert/strict";
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  test,
} from "node:test";
import { createApp } from "./app.js";
import { connectDb, migrate, createLoginCode, verifyLoginCode } from "./db.js";
import { computeVat } from "./invoice.js";
import { fileKeyFromEnv } from "./fileCrypto.js";
import { processOutbox } from "./billing.js";
import { sendChecked } from "./mail.js";
import {
  FORM_DEFAULTS,
  CALL_WINDOWS,
  callDays,
  POLICY_VERSION,
  validateApplication,
  validateStep,
  cleanForm,
  translationDocList,
  preliminaryResult,
} from "../shared/admissions.js";

const DB_URL = process.env.TEST_DATABASE_URL;
if (DB_URL && !new URL(DB_URL).pathname.endsWith("_test"))
  throw new Error(
    "TEST_DATABASE_URL must use a disposable database whose name ends with _test",
  );
const seller = {
  name: "Test Company s.r.o.",
  companyNumber: "12345678",
  vatNumber: "CZ12345678",
  address: "1 Test Street",
  postcode: "100 00",
  city: "Praha",
  country: "Czech Republic",
  registerNote: "",
};
function stripeFake() {
  const intents = new Map(),
    keys = new Map();
  return {
    intents,
    keys,
    paymentIntents: {
      async create(params, { idempotencyKey }) {
        if (keys.has(idempotencyKey))
          return intents.get(keys.get(idempotencyKey));
        const id = `pi_test${keys.size + 1}`;
        const pi = {
          id,
          client_secret: id + "_secret",
          status: "requires_payment_method",
          created: 1790000000,
          ...params,
        };
        keys.set(idempotencyKey, id);
        intents.set(id, pi);
        return pi;
      },
      async retrieve(id) {
        if (!intents.has(id)) throw new Error("Missing intent");
        return intents.get(id);
      },
      async cancel(id) {
        const pi = intents.get(id);
        pi.status = "canceled";
        return pi;
      },
      async search() {
        return { data: [] };
      },
    },
    sessions: new Map(),
    checkout: {
      sessions: {
        async create(params, { idempotencyKey }) {
          if (keys.has(idempotencyKey))
            return this._all.get(keys.get(idempotencyKey));
          const id = `cs_test${keys.size + 1}`;
          const session = {
            id,
            // The embedded form (ui_mode "form") has a client_secret; a hosted page has a url.
            ...(params.ui_mode === "form"
              ? { client_secret: `${id}_secret_test` }
              : { url: `https://checkout.stripe.test/${id}` }),
            status: "open",
            payment_status: "unpaid",
            payment_intent: null,
            ...params,
          };
          keys.set(idempotencyKey, id);
          this._all.set(id, session);
          return session;
        },
        async retrieve(id) {
          if (!this._all.has(id)) throw new Error("Missing session");
          return this._all.get(id);
        },
        async expire(id) {
          const session = this._all.get(id);
          session.status = "expired";
          return session;
        },
        _all: new Map(),
      },
    },
    /** Simulates the customer paying in the Checkout form. */
    payHosted(sessionId) {
      const session = this.checkout.sessions._all.get(sessionId);
      const item = session.line_items[0].price_data;
      const id = `pi_hosted${intents.size + 1}`;
      intents.set(id, {
        id,
        status: "succeeded",
        amount: item.unit_amount,
        currency: item.currency,
        created: 1790000000,
        ...session.payment_intent_data,
      });
      Object.assign(session, {
        status: "complete",
        payment_status: "paid",
        payment_intent: id,
      });
      return session;
    },
    webhooks: {
      async constructEventAsync(body, sig) {
        if (sig !== "valid") throw new Error("bad signature");
        return JSON.parse(body.toString());
      },
    },
  };
}
const fullForm = (email) => ({
  ...FORM_DEFAULTS,
  fullName: "Synthetic Applicant",
  email,
  citizenshipCountry: "France",
  nationalityCategory: "eu_eea",
  schoolCountry: "France",
  graduationYear: "2026",
  universityId: "mu-plovdiv",
  degree: "Pharmacy",
  intakeSeason: "Next available intake",
  biologyGrade: "60",
  chemistryGrade: "80",
  englishProficiency: "native",
  hasDiploma: true,
  hasTranscript: true,
  examDate: "advisor",
  termsAgreed: true,
  gdprAgreed: true,
  accuracySigned: true,
});

test("shared validation accepts university-specific average and rejects stale dates/forged enums", () => {
  const f = fullForm("synthetic@example.com");
  assert.deepEqual(validateApplication(f), []);
  assert.match(preliminaryResult("mu-plovdiv", "60", "80"), /meets/);
  assert.match(preliminaryResult("mu-pleven", "90", "90"), /review/);
  assert.ok(validateApplication({ ...f, accuracySigned: false }).length);
  // The call time is no longer part of the form: it is booked on Calendly after payment.
  assert.deepEqual(validateApplication({ ...f, consultationDate: "", consultationWindow: "" }), []);
  assert.ok(validateApplication({ ...f, degree: "Fake" }).length);
  assert.ok(validateApplication({ ...f, termsAgreed: "true" }).length);
});
test("provider errors and malformed responses never count as sent", async () => {
  await assert.rejects(
    () =>
      sendChecked(
        {
          emails: {
            send: async () => ({ data: null, error: { message: "rejected" } }),
          },
        },
        { to: "synthetic@example.com" },
      ),
    /rejected/,
  );
  await assert.rejects(() =>
    sendChecked({ emails: { send: async () => ({}) } }, {}),
  );
});

test("serves each pre-rendered page, a real 404, and keeps the Render host out of search", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studybg-static-"));
  fs.writeFileSync(path.join(dir, "index.html"), "home page");
  fs.writeFileSync(path.join(dir, "404.html"), "not found page");
  fs.mkdirSync(path.join(dir, "privacy"));
  fs.writeFileSync(path.join(dir, "privacy", "index.html"), "privacy page");
  const app = createApp({ config: { staticDir: dir, allowedOrigins: [] }, log: () => {} });
  let server;
  await new Promise((r) => (server = app.listen(0, r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.equal(await home.text(), "home page");
    assert.equal(home.headers.get("x-robots-tag"), null);
    const privacy = await fetch(`${base}/privacy/`);
    assert.equal(await privacy.text(), "privacy page");
    const noSlash = await fetch(`${base}/privacy?x=1`, { redirect: "manual" });
    assert.equal(noSlash.status, 301);
    assert.equal(noSlash.headers.get("location"), "/privacy/?x=1");
    const missing = await fetch(`${base}/no-such-page/`);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "not found page");
    const escape = await fetch(`${base}/..%2f..%2fetc/`);
    assert.equal(escape.status, 404);
    // fetch() can't set Host, so ask with http.request.
    const http = await import("node:http");
    const robots = await new Promise((resolve, reject) =>
      http
        .get(`${base}/privacy/`, { headers: { host: "studybg-api.onrender.com" } }, (res) => {
          res.resume();
          resolve(res.headers["x-robots-tag"]);
        })
        .on("error", reject),
    );
    assert.equal(robots, "noindex");
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe(
  "durable application, checkout and review API",
  { skip: !DB_URL && "TEST_DATABASE_URL not set" },
  () => {
    let db,
      server,
      base,
      stripe,
      billing,
      app,
      token,
      otherToken,
      sent,
      failReceipt;
    const codes = new Map();
    const call = (
      path,
      { method = "GET", json, auth = token, headers = {} } = {},
    ) =>
      fetch(base + path, {
        method,
        headers: {
          ...(json ? { "content-type": "application/json" } : {}),
          ...(auth ? { authorization: `Bearer ${auth}` } : {}),
          ...headers,
        },
        body: json ? JSON.stringify(json) : undefined,
      });
    async function login(email) {
      await call("/api/auth/request-code", {
        method: "POST",
        auth: null,
        json: { email },
      });
      const r = await call("/api/auth/verify", {
        method: "POST",
        auth: null,
        json: { email, code: codes.get(email) },
      });
      assert.equal(r.status, 200, await r.clone().text());
      return (await r.json()).token;
    }
    async function draft() {
      const r = await call("/api/applications/app-test-000000001", {
        method: "POST",
        json: { form: fullForm("synthetic@example.com"), currentStep: 8 },
      });
      assert.equal(r.status, 200, await r.clone().text());
      return r.json();
    }
    async function checkout(a) {
      const r = await call("/api/payment-intent", {
        method: "POST",
        json: {
          applicationId: a.id,
          version: a.version,
          policyVersion: POLICY_VERSION,
          amount: 1,
        },
      });
      assert.equal(r.status, 200, await r.clone().text());
      return r.json();
    }
    async function hostedCheckout(a) {
      const r = await call("/api/checkout-session", {
        method: "POST",
        json: {
          applicationId: a.id,
          version: a.version,
          policyVersion: POLICY_VERSION,
        },
      });
      assert.equal(r.status, 200, await r.clone().text());
      return r.json();
    }
    async function sessionWebhook(session) {
      return call("/api/stripe/webhook", {
        method: "POST",
        auth: null,
        json: { type: "checkout.session.completed", data: { object: session } },
        headers: { "stripe-signature": "valid" },
      });
    }
    async function webhook(pi) {
      return call("/api/stripe/webhook", {
        method: "POST",
        auth: null,
        json: { type: "payment_intent.succeeded", data: { object: pi } },
        headers: { "stripe-signature": "valid" },
      });
    }
    before(async () => {
      db = connectDb(DB_URL);
      await db.query(
        "DROP TABLE IF EXISTS staff_audit,email_outbox,invoices,invoice_counter,application_consents,applications,activity,documents,sessions,login_codes,users CASCADE",
      );
      await migrate(db);
      await migrate(db);
    });
    beforeEach(async () => {
      await db.query(
        "TRUNCATE staff_audit,email_outbox,invoices,invoice_counter,application_consents,applications,activity,documents,sessions,login_codes,users CASCADE",
      );
      codes.clear();
      stripe = stripeFake();
      sent = [];
      failReceipt = false;
      billing = {
        seller,
        fromEmail: "billing@example.com",
        saleNotifyEmail: "owner@example.com",
        invoiceStartNumber: 501,
        replyTo: "support@example.com",
        bookingUrl: "https://calendly.com/test/30min",
        // The real lookup asks the Czech National Bank; tests never touch the network.
        czkRate: async () => ({ rate: 24.5, date: "2026-11-06" }),
        resend: {
          emails: {
            async send(payload, opts) {
              if (failReceipt && payload.to === "synthetic@example.com")
                return {
                  data: null,
                  error: { message: "temporary provider rejection" },
                };
              const existing = sent.find((x) => x.key === opts?.idempotencyKey);
              if (existing) return { data: { id: existing.id }, error: null };
              const id = "mail_" + (sent.length + 1);
              sent.push({ id, payload, key: opts?.idempotencyKey });
              return { data: { id }, error: null };
            },
          },
        },
      };
      app = createApp({
        stripe,
        billing,
        accounts: {
          db,
          fileKey: fileKeyFromEnv("local-test-file-key"),
          deliverCode: async (e, c) => codes.set(e, c),
          rateLimits: { requestCode: 1000, verify: 1000, upload: 1000, codes: { emailPerHour: 1000, emailPerDay: 1000, sitePerHour: 1000 } },
        },
        config: {
          publishableKey: "pk_test_fake",
          webhookSecret: "whsec_fake",
          allowedOrigins: ["https://studybg.ac"],
          checkoutEnabled: true,
          legalApproved: true,
          bookingUrl: "https://calendly.com/test/30min",
          staffEmails: ["reviewer@example.com"],
        },
        log: () => {},
      });
      await new Promise((r) => (server = app.listen(0, r)));
      base = `http://127.0.0.1:${server.address().port}`;
      token = await login("synthetic@example.com");
      otherToken = await login("other@example.com");
    });
    afterEach(async () => {
      if (server) {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
      }
    });
    test("staff check answers false for ordinary users and true for staff, never an error", async () => {
      const ordinary = await call("/api/staff/me");
      assert.equal(ordinary.status, 200);
      assert.deepEqual(await ordinary.json(), { staff: false });
      const staffToken = await login("reviewer@example.com");
      assert.deepEqual(await (await call("/api/staff/me", { auth: staffToken })).json(), { staff: true });
      assert.equal((await call("/api/staff/me", { auth: null })).status, 401);
    });
    test("readiness includes accounts and payment prerequisites", async () => {
      assert.equal((await call("/api/ready")).status, 200);
      assert.equal(
        (await (await call("/api/health")).json()).paymentsReady,
        true,
      );
    });
    test("saves the complete application; enforces ownership and optimistic version checks", async () => {
      const a = await draft();
      assert.equal(a.form.biologyGrade, "60");
      assert.equal(a.form.schoolCountry, "France");
      assert.equal(a.form.termsAgreed, true);
      assert.equal(
        (await call(`/api/applications/${a.id}`, { auth: otherToken })).status,
        404,
      );
      assert.equal(
        (await call(`/api/applications/${a.id}`, { auth: null })).status,
        401,
      );
      assert.equal(
        (
          await call(`/api/applications/${a.id}`, {
            method: "POST",
            json: { ...a, version: 0 },
          })
        ).status,
        409,
      );
    });
    test("checkout uses fixed server price, locks the form, and reuses the intent", async () => {
      const a = await draft(),
        pi = await checkout(a),
        again = await checkout(a);
      assert.equal(pi.amount, 18000);
      assert.equal(pi.paymentIntentId, again.paymentIntentId);
      assert.equal(stripe.keys.size, 1);
      assert.equal(
        (await call(`/api/applications/${a.id}`, { method: "POST", json: a }))
          .status,
        409,
      );
      const { rows } = await db.query("SELECT * FROM application_consents");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].form_snapshot.biologyGrade, "60");
      assert.equal(
        (
          await call(
            `/api/payment-intent/${pi.paymentIntentId}?applicationId=${a.id}`,
            { auth: otherToken },
          )
        ).status,
        404,
      );
    });
    test("embedded Checkout: Checkout Studio settings, fixed server price, form lock and session reuse", async () => {
      const a = await draft();
      const first = await hostedCheckout(a);
      const again = await hostedCheckout(a);
      assert.equal(first.sessionId, again.sessionId);
      assert.equal(first.client_secret, `${first.sessionId}_secret_test`);
      assert.equal(first.url, undefined);
      const s = await stripe.checkout.sessions.retrieve(first.sessionId);
      assert.equal(s.ui_mode, "form");
      assert.equal(s.locale, "en");
      assert.equal(s.mode, "payment");
      assert.equal(s.billing_address_collection, "auto");
      assert.deepEqual(s.phone_number_collection, { enabled: false });
      assert.deepEqual(s.automatic_tax, { enabled: false });
      assert.deepEqual(s.name_collection, {
        individual: { enabled: true, optional: true },
      });
      assert.equal(s.submit_type, "auto");
      assert.deepEqual(s.saved_payment_method_options, {
        payment_method_save: "enabled",
      });
      assert.equal(s.integration_identifier, "custom_embedded_web_0001");
      // Not part of the form setup: hosted-page-only and subscription-only settings.
      for (const gone of [
        "origin_context",
        "allow_promotion_codes",
        "success_url",
        "cancel_url",
        "payment_method_collection",
      ])
        assert.equal(s[gone], undefined, gone);
      assert.equal(s.line_items[0].price_data.unit_amount, 18000);
      assert.equal(s.line_items[0].price_data.currency, "eur");
      assert.equal(s.client_reference_id, a.id);
      assert.equal(s.payment_intent_data.metadata.application_id, a.id);
      // The form is locked and the consent snapshot recorded, as with the embedded flow.
      assert.equal(
        (await call(`/api/applications/${a.id}`, { method: "POST", json: a }))
          .status,
        409,
      );
      assert.equal(
        (await db.query("SELECT * FROM application_consents")).rows.length,
        1,
      );
      // The embedded endpoint can't start a second payment for the same application.
      const r = await call("/api/payment-intent", {
        method: "POST",
        json: { applicationId: a.id, version: a.version, policyVersion: POLICY_VERSION },
      });
      assert.equal(r.status, 409);
    });
    test("embedded Checkout: paid session settles once via webhook and return page", async () => {
      const a = await draft();
      const { sessionId } = await hostedCheckout(a);
      // Before payment the return page reports not paid.
      let status = await (
        await call(`/api/checkout-session/${sessionId}?applicationId=${a.id}`)
      ).json();
      assert.equal(status.paid, false);
      const session = stripe.payHosted(sessionId);
      // Stripe also sends payment_intent.succeeded; order must not matter.
      assert.equal(
        (await webhook(stripe.intents.get(session.payment_intent))).status,
        200,
      );
      assert.equal((await sessionWebhook(session)).status, 200);
      assert.equal((await sessionWebhook(session)).status, 200);
      status = await (
        await call(`/api/checkout-session/${sessionId}?applicationId=${a.id}`)
      ).json();
      assert.equal(status.paid, true);
      assert.equal(status.amount, 18000);
      const app = (
        await db.query("SELECT * FROM applications WHERE id=$1", [a.id])
      ).rows[0];
      assert.ok(app.paid_at);
      assert.equal(app.status, "submitted");
      assert.equal(app.payment_intent_id, session.payment_intent);
      const inv = await db.query("SELECT * FROM invoices");
      assert.equal(inv.rows.length, 1);
      assert.equal(Number(inv.rows[0].invoice_number), 501);
      assert.equal(
        (await db.query("SELECT * FROM email_outbox")).rows.length,
        2,
      );
      // Another user can't read this payment's status.
      assert.equal(
        (
          await call(`/api/checkout-session/${sessionId}?applicationId=${a.id}`, {
            auth: otherToken,
          })
        ).status,
        404,
      );
      // A paid application can't open another payment page.
      const fresh = await (await call(`/api/applications/${a.id}`)).json();
      const r = await call("/api/checkout-session", {
        method: "POST",
        json: { applicationId: a.id, version: fresh.version, policyVersion: POLICY_VERSION },
      });
      assert.equal(r.status, 409);
    });
    test("embedded Checkout: reopening to edit closes the open session", async () => {
      const a = await draft();
      const { sessionId } = await hostedCheckout(a);
      const r = await call(`/api/applications/${a.id}/reopen`, {
        method: "POST",
        json: {},
      });
      assert.equal(r.status, 200, await r.clone().text());
      assert.equal(
        (await stripe.checkout.sessions.retrieve(sessionId)).status,
        "expired",
      );
      const reopened = await r.json();
      assert.equal(reopened.status, "draft");
      const next = await hostedCheckout(reopened);
      assert.notEqual(next.sessionId, sessionId);
    });
    test("embedded Checkout: an open hosted-page session from the earlier flow is closed and replaced", async () => {
      const a = await draft();
      const first = await hostedCheckout(a);
      // Make the stored session look like a hosted page: open, with a url and no client_secret.
      const old = await stripe.checkout.sessions.retrieve(first.sessionId);
      delete old.client_secret;
      old.url = "https://checkout.stripe.test/old";
      const next = await hostedCheckout(a);
      assert.notEqual(next.sessionId, first.sessionId);
      assert.ok(next.client_secret);
      assert.equal(
        (await stripe.checkout.sessions.retrieve(first.sessionId)).status,
        "expired",
      );
    });
    test("cancels unpaid checkout before editing; retains each accepted version", async () => {
      const a = await draft(),
        pi = await checkout(a);
      const reopened = await (
        await call(`/api/applications/${a.id}/reopen`, {
          method: "POST",
          json: {},
        })
      ).json();
      assert.equal(stripe.intents.get(pi.paymentIntentId).status, "canceled");
      const again = await checkout(reopened);
      assert.notEqual(again.paymentIntentId, pi.paymentIntentId);
      assert.equal(
        (await db.query("SELECT * FROM application_consents")).rows.length,
        2,
      );
    });
    test("an uncertain create is durably reserved and cannot generate a new charge after idempotency expires", async () => {
      const a = await draft();
      stripe.paymentIntents.create = async () => {
        throw new Error("provider timeout");
      };
      assert.equal(
        (
          await call("/api/payment-intent", {
            method: "POST",
            json: {
              applicationId: a.id,
              version: a.version,
              policyVersion: POLICY_VERSION,
            },
          })
        ).status,
        500,
      );
      const row = (await db.query("SELECT * FROM applications")).rows[0];
      assert.ok(row.checkout_started_at);
      assert.equal(row.status, "checkout");
      assert.equal(
        (
          await call(`/api/applications/${a.id}/reopen`, {
            method: "POST",
            json: {},
          })
        ).status,
        409,
      );
      await db.query(
        "UPDATE applications SET checkout_started_at=now()-interval '25 hours'",
      );
      assert.equal(
        (
          await call("/api/payment-intent", {
            method: "POST",
            json: {
              applicationId: a.id,
              version: a.version,
              policyVersion: POLICY_VERSION,
            },
          })
        ).status,
        409,
      );
    });
    test("webhook persists invoice and recipient jobs before acknowledgment; redelivery deduplicates", async () => {
      const a = await draft(),
        p = await checkout(a),
        pi = stripe.intents.get(p.paymentIntentId);
      pi.status = "succeeded";
      assert.equal((await webhook(pi)).status, 200);
      assert.equal((await webhook(pi)).status, 200);
      assert.equal(sent.length, 0);
      assert.equal((await db.query("SELECT * FROM invoices")).rows.length, 1);
      assert.equal(
        (await db.query("SELECT * FROM email_outbox")).rows.length,
        2,
      );
      assert.equal(
        (await (await call(`/api/applications/${a.id}`)).json()).payment.status,
        "paid",
      );
      await processOutbox(db, billing);
      assert.equal(sent.length, 2);
      assert.equal(
        sent[0].payload.attachments[0].filename,
        "StudyBg-Invoice-0000000501.pdf",
      );
      assert.ok(
        (await db.query("SELECT pdf FROM invoices")).rows[0].pdf.length > 1000,
      );
      await processOutbox(db, billing);
      assert.equal(sent.length, 2);
    });
    test("booking link and invoice appear only after payment, and only for the owner", async () => {
      const a = await draft(),
        p = await checkout(a),
        pi = stripe.intents.get(p.paymentIntentId);
      const status = () =>
        call(`/api/payment-intent/${p.paymentIntentId}?applicationId=${a.id}`).then((r) => r.json());
      const before = await status();
      assert.equal(before.paid, false);
      assert.equal(before.bookingUrl, undefined);
      assert.equal(before.invoice, undefined);
      assert.doesNotMatch(JSON.stringify(await (await call("/api/me")).json()), /calendly/);
      pi.status = "succeeded";
      const paid = await status();
      assert.equal(paid.paid, true);
      const booking = new URL(paid.bookingUrl);
      assert.equal(booking.origin + booking.pathname, "https://calendly.com/test/30min");
      assert.equal(booking.searchParams.get("email"), "synthetic@example.com");
      assert.equal(booking.searchParams.get("name"), "Synthetic Applicant");
      assert.deepEqual(
        { ...paid.invoice, issuedAt: undefined },
        {
          number: "0000000501",
          issuedAt: undefined,
          currency: "eur",
          grossAmount: 18000,
          netAmount: 14876,
          vatAmount: 3124,
          vatRatePercent: 21,
          paymentIntentId: p.paymentIntentId,
        },
      );
      // Another signed-in user never gets it.
      assert.equal(
        (await call(`/api/payment-intent/${p.paymentIntentId}?applicationId=${a.id}`, { auth: otherToken })).status,
        404,
      );
      assert.equal((await call("/api/payment-intent/" + p.paymentIntentId + "?applicationId=" + a.id, { auth: null })).status, 401);
    });
    test("invoice PDF and Stripe receipt are downloadable only by the paying owner", async () => {
      const a = await draft(),
        p = await checkout(a),
        pi = stripe.intents.get(p.paymentIntentId);
      pi.status = "succeeded";
      pi.latest_charge = { receipt_url: "https://pay.stripe.test/receipts/abc" };
      await webhook(pi);
      const pdfPath = `/api/me/invoices/${p.paymentIntentId}/pdf`;
      const res = await call(pdfPath);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/pdf");
      assert.match(res.headers.get("content-disposition"), /StudyBg-Invoice-0000000501\.pdf/);
      const bytes = Buffer.from(await res.arrayBuffer());
      assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
      assert.equal((await call(pdfPath, { auth: otherToken })).status, 404);
      assert.equal((await call(pdfPath, { auth: null })).status, 401);
      assert.equal((await call("/api/me/invoices/pi_unknown/pdf")).status, 404);
      const receipt = await (await call(`/api/me/receipts/${p.paymentIntentId}`)).json();
      assert.equal(receipt.url, "https://pay.stripe.test/receipts/abc");
      assert.equal((await call(`/api/me/receipts/${p.paymentIntentId}`, { auth: otherToken })).status, 404);
    });
    test("the invoice is built on demand if the receipt email has not been sent yet", async () => {
      const a = await draft(),
        p = await checkout(a),
        pi = stripe.intents.get(p.paymentIntentId);
      pi.status = "succeeded";
      await webhook(pi);
      assert.equal((await db.query("SELECT pdf FROM invoices")).rows[0].pdf, null);
      assert.equal((await call(`/api/me/invoices/${p.paymentIntentId}/pdf`)).status, 200);
      const row = (await db.query("SELECT pdf, payload FROM invoices")).rows[0];
      assert.ok(row.pdf.length > 1000);
      assert.deepEqual(row.payload.czkRate, { rate: 24.5, date: "2026-11-06" });
    });
    test("failed receipt remains pending while accepted sale alert is not resent", async () => {
      const a = await draft(),
        p = await checkout(a),
        pi = stripe.intents.get(p.paymentIntentId);
      pi.status = "succeeded";
      await webhook(pi);
      failReceipt = true;
      await processOutbox(db, billing, { log: () => {} });
      let jobs = (
        await db.query("SELECT kind,state FROM email_outbox ORDER BY kind")
      ).rows;
      assert.equal(jobs.find((j) => j.kind === "receipt").state, "pending");
      assert.equal(jobs.find((j) => j.kind === "sale").state, "accepted");
      failReceipt = false;
      await db.query("UPDATE email_outbox SET next_attempt_at=now()");
      await processOutbox(db, billing);
      assert.equal(sent.length, 2);
      assert.equal(
        sent.filter((s) => s.payload.to === "owner@example.com").length,
        1,
      );
    });
    test("old ambiguous email attempt requires review instead of automatic resend", async () => {
      const a = await draft(),
        p = await checkout(a),
        pi = stripe.intents.get(p.paymentIntentId);
      pi.status = "succeeded";
      await webhook(pi);
      await db.query(
        "UPDATE email_outbox SET first_attempt_at=now()-interval '25 hours'",
      );
      await processOutbox(db, billing);
      assert.equal(sent.length, 0);
      assert.equal(
        (
          await db.query(
            "SELECT count(*) FROM email_outbox WHERE state='needs_review'",
          )
        ).rows[0].count,
        "2",
      );
    });
    test("staff access is deny-by-default and reviews create applicant activity and durable notifications", async () => {
      const a = await draft(),
        p = await checkout(a),
        pi = stripe.intents.get(p.paymentIntentId);
      pi.status = "succeeded";
      await webhook(pi);
      assert.equal((await call("/api/staff/applications")).status, 403);
      const reviewer = await login("reviewer@example.com");
      assert.equal(
        (await call("/api/staff/applications", { auth: reviewer })).status,
        200,
      );
      assert.equal(
        (
          await call(`/api/staff/applications/${a.id}/review`, {
            method: "POST",
            auth: reviewer,
            json: {
              status: "action_needed",
              note: "Please upload a clearer transcript.",
            },
          })
        ).status,
        200,
      );
      assert.equal(
        (await db.query("SELECT * FROM staff_audit")).rows.length,
        1,
      );
      assert.equal(
        (
          await db.query(
            "SELECT * FROM email_outbox WHERE kind='status_notice'",
          )
        ).rows.length,
        1,
      );
    });
    test("invalid signatures, mismatched amounts and stale policy versions are rejected", async () => {
      const a = await draft();
      assert.equal(
        (
          await call("/api/payment-intent", {
            method: "POST",
            json: {
              applicationId: a.id,
              version: a.version,
              policyVersion: "old",
            },
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await call("/api/stripe/webhook", {
            method: "POST",
            json: {},
            headers: { "stripe-signature": "bad" },
          })
        ).status,
        400,
      );
      const p = await checkout(a),
        pi = stripe.intents.get(p.paymentIntentId);
      pi.status = "succeeded";
      pi.amount = 1;
      assert.equal((await webhook(pi)).status, 500);
      assert.equal((await db.query("SELECT * FROM invoices")).rows.length, 0);
    });
    test("translation files upload under their own category and staff can see them", async () => {
      const pdf = Buffer.from("%PDF-1.4 synthetic diploma to translate");
      const up = await fetch(
        base + "/api/me/documents?category=translation&filename=diploma-bg.pdf",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/octet-stream",
          },
          body: pdf,
        },
      );
      assert.equal(up.status, 201, await up.clone().text());
      const { document } = await up.json();
      assert.equal(document.category, "translation");
      assert.equal(document.categoryLabel, "Document for translation");
      const bad = await fetch(base + "/api/me/documents?category=nonsense", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/octet-stream",
        },
        body: pdf,
      });
      assert.equal(bad.status, 400);
    });
    test("translation step is optional; asking for help needs a document type", () => {
      const base = { ...FORM_DEFAULTS };
      assert.deepEqual(validateStep(6, base), []);
      assert.equal(
        validateStep(6, { ...base, swornTranslationRequested: true }).length,
        1,
      );
      assert.deepEqual(
        validateStep(6, {
          ...base,
          swornTranslationRequested: true,
          translationDocs: "diploma,transcript",
        }),
        [],
      );
      assert.deepEqual(translationDocList("diploma,bogus,diploma,police"), [
        "diploma",
        "police",
      ]);
      assert.equal(
        cleanForm({ translationDocs: "diploma", translationNote: "x".repeat(2000) })
          .translationNote.length,
        1000,
      );
    });
    test("staff document review is audited and visible to its owner", async () => {
      const pdf = Buffer.from("%PDF-1.4 synthetic test document");
      const uploaded = await fetch(
        base + "/api/me/documents?category=transcript&filename=transcript.pdf",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/octet-stream",
          },
          body: pdf,
        },
      );
      assert.equal(uploaded.status, 201, await uploaded.clone().text());
      const { document } = await uploaded.json();
      assert.equal(
        (await call(`/api/staff/documents/${document.id}/file`)).status,
        403,
      );
      const reviewer = await login("reviewer@example.com");
      const file = await call(`/api/staff/documents/${document.id}/file`, {
        auth: reviewer,
      });
      assert.equal(file.status, 200, await file.clone().text());
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), pdf);
      assert.equal(
        (
          await call(`/api/staff/documents/${document.id}/review`, {
            auth: reviewer,
            method: "POST",
            json: {
              status: "action_needed",
              note: "Please provide the second page.",
            },
          })
        ).status,
        200,
      );
      const docs = await (await call("/api/me/documents")).json();
      assert.equal(docs.documents[0].status, "action_needed");
      assert.equal(
        docs.documents[0].reviewNote,
        "Please provide the second page.",
      );
      assert.equal(
        (await db.query("SELECT * FROM staff_audit")).rows.length,
        2,
      );
    });

    test("payment reconciliation survives webhook arriving before intent persistence", async () => {
      const a = await draft(),
        p = await checkout(a),
        pi = stripe.intents.get(p.paymentIntentId);
      pi.status = "succeeded";
      await db.query(
        "UPDATE applications SET payment_intent_id=NULL WHERE id=$1",
        [a.id],
      );
      assert.equal((await webhook(pi)).status, 200);
      await db.query(
        "UPDATE applications SET payment_intent_id=$2 WHERE id=$1",
        [a.id, pi.id],
      );
      assert.equal(
        (await call(`/api/payment-intent/${pi.id}?applicationId=${a.id}`))
          .status,
        200,
      );
      assert.equal(
        (await (await call(`/api/applications/${a.id}`)).json()).payment.status,
        "paid",
      );
      await db.query("UPDATE applications SET status='in_review' WHERE id=$1", [
        a.id,
      ]);
      await webhook(pi);
      assert.equal(
        (await (await call(`/api/applications/${a.id}`)).json()).status,
        "in_review",
      );
      assert.equal((await db.query("SELECT * FROM invoices")).rows.length, 1);
    });

    // Real PostgreSQL is required to exercise independent-session advisory locks.
    test(
      "concurrent code verification consumes a code exactly once",
      { skip: process.env.PGLITE_TEST === "true" },
      async () => {
        const { code } = await createLoginCode(db, "race@example.com");
        const r = await Promise.all([
          verifyLoginCode(db, "race@example.com", code),
          verifyLoginCode(db, "race@example.com", code),
        ]);
        assert.equal(r.filter((x) => x.token).length, 1);
      },
    );
    test(
      "concurrent duplicate webhooks allocate only one invoice",
      { skip: process.env.PGLITE_TEST === "true" },
      async () => {
        const a = await draft(),
          p = await checkout(a),
          pi = stripe.intents.get(p.paymentIntentId);
        pi.status = "succeeded";
        const r = await Promise.all([webhook(pi), webhook(pi), webhook(pi)]);
        assert.ok(r.every((x) => x.status === 200));
        assert.equal((await db.query("SELECT * FROM invoices")).rows.length, 1);
        await Promise.all([
          processOutbox(db, billing),
          processOutbox(db, billing),
        ]);
        assert.equal(sent.length, 2);
      },
    );
    after(async () => {
      await db.end();
    });
  },
);
describe("VAT math (computeVat)", () => {
  test("not VAT-registered: the full gross amount is the net amount, no VAT charged", () => {
    assert.deepEqual(computeVat(18000, false), {
      netMinor: 18000,
      vatMinor: 0,
    });
  });

  test("VAT-registered: the €180 fee is VAT-inclusive; net + VAT sum back exactly at the Czech 21% rate", () => {
    const { netMinor, vatMinor } = computeVat(18000, true);
    assert.deepEqual({ netMinor, vatMinor }, { netMinor: 14876, vatMinor: 3124 });
    assert.equal(netMinor + vatMinor, 18000);
    assert.equal(Math.round(netMinor * 1.21), 18000);
  });

  test("rounding never loses or invents a cent, across a range of amounts", () => {
    for (const amount of [1, 99, 100, 12345, 18000, 999999]) {
      const { netMinor, vatMinor } = computeVat(amount, true);
      assert.equal(netMinor + vatMinor, amount);
    }
  });
});
