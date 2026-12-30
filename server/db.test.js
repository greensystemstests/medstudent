// Connection-setup tests. No database needed: pg.Pool connects lazily.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import crypto from 'node:crypto';
import { assertDirectConnection, connectDb, tlsOptions } from './db.js';
import { decryptFile, encryptFile } from './fileCrypto.js';

const DIRECT = 'postgresql://u:p@ep-cool-123456.eu-central-1.aws.neon.tech/studybg?sslmode=require';
const POOLED = 'postgresql://u:p@ep-cool-123456-pooler.eu-central-1.aws.neon.tech/studybg?sslmode=require';

test('no DATABASE_URL means no database (account features answer 503)', () => {
  assert.equal(connectDb(undefined), null);
  assert.equal(connectDb(''), null);
});

test("Neon's pooled endpoint is refused; direct, Render and local URLs are accepted", () => {
  assert.throws(() => assertDirectConnection(POOLED), /pooled endpoint/);
  assert.throws(() => connectDb(POOLED), /direct connection string/);
  for (const ok of [
    DIRECT,
    'postgres://u:p@dpg-abc123-a/studybg_db',
    'postgres://u:p@localhost:5432/studybg_test',
    'not a url at all',
  ])
    assert.doesNotThrow(() => assertDirectConnection(ok));
});

test('a dropped idle connection is logged, never an uncaught exception', async () => {
  const pool = connectDb(DIRECT);
  const logged = [];
  const original = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  try {
    assert.doesNotThrow(() => pool.emit('error', new Error('terminating connection')));
  } finally {
    console.error = original;
    await pool.end();
  }
  assert.match(logged[0], /idle connection error: terminating connection/);
});

test('Neon connections use TLS even if sslmode is missing from the URL', async () => {
  const pool = connectDb('postgresql://u:p@ep-cool-123456.eu-central-1.aws.neon.tech/studybg');
  try {
    assert.ok(pool.options.ssl, 'ssl should be enabled for *.neon.tech');
  } finally {
    await pool.end();
  }
});

test("the database's certificate is checked on Neon, and elsewhere once its CA is configured", () => {
  assert.equal(tlsOptions(DIRECT, '').rejectUnauthorized, true);
  assert.equal(tlsOptions('postgres://u:p@localhost:5432/studybg_test', ''), false);
  const supabase = 'postgres://u:p@db.abc.supabase.co:5432/postgres';
  assert.deepEqual(tlsOptions(supabase, 'PEM\\nDATA'), { ca: 'PEM\nDATA', rejectUnauthorized: true });
  // Without the CA these providers' certificates cannot be verified; the connection stays encrypted.
  assert.equal(tlsOptions(supabase, '').rejectUnauthorized, false);
  // A look-alike host is not Neon.
  assert.equal(tlsOptions('postgres://u:p@x.neon.tech.evil.com/db?sslmode=require', '').rejectUnauthorized, false);
});

test('a stored file with a shortened authentication tag is refused', () => {
  const key = crypto.randomBytes(32);
  const ids = { userId: 'u', documentId: 'd' };
  const box = encryptFile(key, Buffer.from('hello'), ids);
  assert.equal(decryptFile(key, box, ids).toString(), 'hello');
  assert.throws(() => decryptFile(key, { ...box, authTag: box.authTag.subarray(0, 4) }, ids));
});
