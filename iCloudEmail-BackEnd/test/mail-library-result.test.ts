import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FetchedMessage } from '../src/imap/client.js';

const dir = mkdtempSync(join(tmpdir(), 'ihme-mail-library-'));
process.env.NODE_ENV = 'test';
process.env.SECRET_MASTER_KEY = 'mail-library-test-fixture-0123456789';
process.env.DATABASE_PATH = join(dir, 'test.sqlite');

const { listMailLibrary } = await import('../src/services/aliasService.js');
const { closeDb, getDb } = await import('../src/db/index.js');
const db = getDb();
const now = Date.now();

for (const id of ['a', 'b', 'no-alias', 'disabled']) {
  db.prepare(
    `INSERT INTO accounts (id, label, client_id, status, disabled, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, ?)`,
  ).run(id, id, `client-${id}`, id === 'disabled' ? 1 : 0, now, now);
  db.prepare(
    `INSERT INTO imap_configs (id, account_id, label, host, port, secure, username, password_enc, created_at, updated_at)
     VALUES (?, ?, ?, 'imap.example.invalid', 993, 1, ?, 'unused', ?, ?)`,
  ).run(`imap-${id}`, id, id, `${id}@example.invalid`, now, now);
  if (id !== 'no-alias') {
    db.prepare(
      `INSERT INTO aliases (id, account_id, anonymous_id, hme, is_active, synced_at)
       VALUES (?, ?, ?, ?, 1, ?)`,
    ).run(`alias-${id}`, id, `anonymous-${id}`, `${id}@example.invalid`, now);
  }
}

test('mail library reports partial, total, and recovered pulls while retaining successful messages', async () => {
  const offline = new Set(['imap-b']);
  const called = new Set<string>();
  const fetchFixture = async (id: string): Promise<FetchedMessage[]> => {
    called.add(id);
    if (offline.has(id)) throw new Error('Offline fixture');
    return [
      {
        uid: 1,
        from: 'sender@example.invalid',
        to: `${id.slice(5)}@example.invalid`,
        subject: 'fixture',
        date: new Date(now).toISOString(),
        text: '',
        html: null,
        codes: [],
        links: [],
      },
    ];
  };

  const partial = await listMailLibrary(1440, fetchFixture);
  assert.equal(partial.attemptedAccounts, 2);
  assert.equal(partial.failedAccounts, 1);
  assert.deepEqual(
    partial.messages.map((message) => message.accountId),
    ['a'],
  );
  assert.deepEqual([...called].sort(), ['imap-a', 'imap-b']);

  offline.add('imap-a');
  assert.deepEqual(await listMailLibrary(1440, fetchFixture), {
    messages: [],
    attemptedAccounts: 2,
    failedAccounts: 2,
  });

  offline.clear();
  const recovered = await listMailLibrary(1440, fetchFixture);
  assert.equal(recovered.failedAccounts, 0);
  assert.equal(recovered.attemptedAccounts, 2);
  assert.deepEqual(recovered.messages.map((message) => message.accountId).sort(), ['a', 'b']);

  db.prepare('UPDATE accounts SET disabled = 1').run();
  assert.deepEqual(await listMailLibrary(1440, fetchFixture), {
    messages: [],
    attemptedAccounts: 0,
    failedAccounts: 0,
  });
});

test.after(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});
