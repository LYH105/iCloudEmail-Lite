import assert from 'node:assert/strict';
import test from 'node:test';
import type { LibraryMessage } from '../src/types';
import {
  mailCacheStorageKey,
  mailMessageKey,
  mergeMailMessages,
  mailCompleteThrough,
  mailRefreshSpan,
  mailRefreshCompletion,
} from '../src/features/mail/mailCacheLogic';

function message(overrides: Partial<LibraryMessage> = {}): LibraryMessage {
  return {
    uid: 1,
    accountId: 'account-1',
    alias: 'alias@icloud.com',
    from: 'sender@example.com',
    to: 'alias@icloud.com',
    subject: 'Code',
    date: '2026-08-31T00:00:00.000Z',
    text: 'old',
    html: null,
    codes: [],
    links: [],
    ...overrides,
  };
}

test('mail key separates accounts and recipient aliases', () => {
  assert.notEqual(mailMessageKey(message()), mailMessageKey(message({ accountId: 'account-2' })));
  assert.notEqual(mailMessageKey(message()), mailMessageKey(message({ alias: 'other@icloud.com' })));
});

test('merge deduplicates, lets fetched copies win, trims the time window, and sorts newest first', () => {
  const now = Date.parse('2026-08-31T12:00:00.000Z');
  const existing = [
    message({ uid: 1, date: '2026-08-31T10:00:00.000Z', text: 'old copy' }),
    message({ uid: 2, date: '2026-08-29T10:00:00.000Z' }),
  ];
  const fetched = [
    message({ uid: 1, date: '2026-08-31T10:00:00.000Z', text: 'fresh copy' }),
    message({ uid: 3, date: '2026-08-31T11:00:00.000Z' }),
  ];

  const merged = mergeMailMessages(existing, fetched, 24 * 60, now);
  assert.deepEqual(
    merged.map((item) => item.uid),
    [3, 1],
  );
  assert.equal(merged[1]?.text, 'fresh copy');
});

test('persistent cache key is explicitly namespaced', () => {
  assert.equal(mailCacheStorageKey('v1-deadbeef', '1440'), 'v1-deadbeef:1440');
});

test('a partial or failed pull never advances the last complete refresh watermark', () => {
  const first = Date.parse('2026-08-31T12:00:00Z');
  const partial = first + 10 * 60_000;
  const recovery = first + 30 * 60_000;
  const previous = mailRefreshCompletion(null, first, { attemptedAccounts: 2, failedAccounts: 0 });
  assert.deepEqual(previous, { completeThrough: first, error: '' });
  for (const failedAccounts of [1, 2]) {
    const incomplete = mailRefreshCompletion(first, partial, { attemptedAccounts: 2, failedAccounts });
    assert.equal(incomplete.completeThrough, first);
    assert.ok(incomplete.error);
    assert.equal(mailRefreshSpan(1440, incomplete.completeThrough, recovery), 33);
  }
  const recovered = mailRefreshCompletion(first, recovery, { attemptedAccounts: 2, failedAccounts: 0 });
  assert.deepEqual(recovered, { completeThrough: recovery, error: '' });
  assert.equal(mailRefreshSpan(1440, recovered.completeThrough, recovery + 60_000), 4);
});

test('first failed pull or legacy cache stays unconfirmed and attempts the selected window', () => {
  assert.equal(mailCompleteThrough(undefined), null);
  assert.equal(mailCompleteThrough(null), null);
  assert.equal(mailCompleteThrough(NaN), null);
  const partial = mailRefreshCompletion(null, 120_000, { attemptedAccounts: 2, failedAccounts: 1 });
  assert.equal(partial.completeThrough, null);
  assert.equal(mailRefreshSpan(1440, partial.completeThrough, 180_000), 1440);
  assert.equal(mailRefreshSpan(1440, 240_000, 180_000), 1440);
  assert.equal(mailRefreshSpan(1440, NaN, 180_000), 1440);
});

test('older or malformed server metadata cannot be mistaken for complete success', () => {
  for (const status of [
    {},
    { attemptedAccounts: 0, failedAccounts: 1 },
    { attemptedAccounts: 1, failedAccounts: -1 },
  ]) {
    const result = mailRefreshCompletion(60_000, 180_000, status);
    assert.equal(result.completeThrough, 60_000);
    assert.ok(result.error);
  }
});
