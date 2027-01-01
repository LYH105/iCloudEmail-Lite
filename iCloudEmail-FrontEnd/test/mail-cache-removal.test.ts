import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { getApiCacheNamespace } from '../src/api';
import {
  ACCOUNT_MAIL_REMOVED_EVENT,
  filterRemovedAccountMail,
  forgetAccountMail,
  peekMailCache,
  writeMailCache,
} from '../src/features/mail/mailCacheStore';
import type { LibraryMessage } from '../src/types';

const message = (accountId: string): LibraryMessage => ({
  accountId,
  uid: 1,
  alias: 'alias@example.invalid',
  from: 'from@example.invalid',
  to: 'to@example.invalid',
  subject: 'fixture',
  date: new Date().toISOString(),
  text: '',
  html: null,
  codes: [],
  links: [],
});

test('deleting one account purges every window, preserves other mail, and rejects stale rows', async (t) => {
  const idb = new IDBFactory();
  const globals = ['indexedDB', 'localStorage', 'window'] as const;
  const original = globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  const events: unknown[] = [];
  const fakeWindow = new EventTarget();
  fakeWindow.addEventListener(ACCOUNT_MAIL_REMOVED_EVENT, (event) =>
    events.push((event as CustomEvent).detail),
  );
  Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
  let credential = 'first-test-namespace';
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: idb });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => credential },
  });
  t.after(() => {
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const namespace = getApiCacheNamespace();
  const put = (minutes: string, messages: LibraryMessage[]) =>
    writeMailCache(minutes, { loadedAt: Date.now(), messages });
  const keep = message('keep');
  const removed = message('removed');
  await put('1440', [removed, keep]);
  await put('4320', [removed]);
  credential = 'other-test-namespace';
  const other = getApiCacheNamespace();
  await put('1440', [removed]);
  credential = 'first-test-namespace';
  const pending = put('10080', [removed, keep]);
  credential = 'other-test-namespace'; // DELETE response arrives after a backend/key switch.
  await forgetAccountMail(removed.accountId, namespace);
  await pending;
  assert.deepEqual(peekMailCache('1440')?.messages, [removed]);
  assert.deepEqual(events, [{ accountId: removed.accountId, namespace }]);
  // The renderer uses this very same filter before displaying the late result.
  assert.deepEqual(filterRemovedAccountMail(namespace, [removed, keep]), [keep]);
  assert.deepEqual(filterRemovedAccountMail(other, [removed]), [removed]);
  credential = 'first-test-namespace';
  await put('43200', [removed, keep]); // A stale refresh must not reinsert the deleted account.
  assert.deepEqual(peekMailCache('1440')?.messages, [keep]);
  assert.deepEqual(peekMailCache('4320')?.messages, []);

  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = idb.open('icloud-hme-mail-cache', 2);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  t.after(() => db.close());
  const windows = await new Promise<
    { namespace: string; windowMinutes: string; messages: LibraryMessage[] }[]
  >((resolve, reject) => {
    const read = db.transaction('windows').objectStore('windows').getAll();
    read.onsuccess = () => resolve(read.result);
    read.onerror = () => reject(read.error);
  });
  assert.deepEqual(windows.find((w) => w.namespace === other)?.messages, [removed]);
  const own = windows.filter((w) => w.namespace === namespace);
  assert.equal(own.length, 4);
  for (const entry of own) assert.deepEqual(entry.messages, entry.windowMinutes === '4320' ? [] : [keep]);
});
