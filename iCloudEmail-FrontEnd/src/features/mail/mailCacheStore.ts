import { CLEAR_PRIVATE_CACHE_EVENT, getApiCacheNamespace } from '../../api';
import type { LibraryMessage } from '../../types';
import {
  MAIL_CACHE_MAX_ENTRIES,
  MAIL_CACHE_TTL_MS,
  mailCacheStorageKey,
  mailCompleteThrough,
  mergeMailMessages,
} from './mailCacheLogic';

const DATABASE_NAME = 'icloud-hme-mail-cache';
const STORE_NAME = 'windows';
const DATABASE_VERSION = 2;

export interface MailCacheEntry {
  messages: LibraryMessage[];
  loadedAt: number;
  completeThrough: number | null;
}

interface StoredMailCacheEntry extends MailCacheEntry {
  key: string;
  windowMinutes: string;
  namespace: string;
  accessedAt: number;
}

export const ACCOUNT_MAIL_REMOVED_EVENT = 'icloud-hme:account-mail-removed';
export interface AccountMailRemoval {
  accountId: string;
  namespace: string;
}
const memoryCache = new Map<string, MailCacheEntry>();
let cacheRevision = 0;
// Account IDs are generated UUIDs. Keep tombstones for in-flight reads and
// writes; a deleted account cannot legitimately reappear in this namespace.
const removedAccounts = new Map<string, Set<string>>();

export function isMailAccountRemoved(accountId: string, namespace = getApiCacheNamespace()): boolean {
  return removedAccounts.get(namespace)?.has(accountId) ?? false;
}

export function filterRemovedAccountMail(namespace: string, messages: LibraryMessage[]): LibraryMessage[] {
  const removed = removedAccounts.get(namespace);
  return removed ? messages.filter((m) => !removed.has(m.accountId)) : messages;
}
let databasePromise: Promise<IDBDatabase> | null = null;

function currentKey(windowMinutes: string): string {
  return mailCacheStorageKey(getApiCacheNamespace(), windowMinutes);
}

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      // Version 1 keyed entries only by time window, which could expose cached
      // mail after an API-key/backend switch. Recreate the cache rather than
      // attempting to migrate data that has no trustworthy owner namespace.
      if (request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.deleteObjectStore(STORE_NAME);
      }
      request.result.createObjectStore(STORE_NAME, { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('无法打开邮件缓存'));
  });
  return databasePromise;
}

function deleteStoredKey(database: IDBDatabase, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).delete(key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('无法清理邮件缓存'));
    transaction.onabort = () => reject(transaction.error ?? new Error('邮件缓存清理已中止'));
  });
}

export function peekMailCache(windowMinutes: string): MailCacheEntry | null {
  const key = currentKey(windowMinutes);
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.loadedAt > MAIL_CACHE_TTL_MS) {
    memoryCache.delete(key);
    return null;
  }
  return entry;
}

export async function readMailCache(windowMinutes: string): Promise<MailCacheEntry | null> {
  const namespace = getApiCacheNamespace();
  const key = mailCacheStorageKey(namespace, windowMinutes);
  const revision = cacheRevision;
  const memory = peekMailCache(windowMinutes);
  if (memory) return memory;
  try {
    const database = await openDatabase();
    const stored = await new Promise<StoredMailCacheEntry | undefined>((resolve, reject) => {
      const request = database.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key);
      request.onsuccess = () => resolve(request.result as StoredMailCacheEntry | undefined);
      request.onerror = () => reject(request.error ?? new Error('无法读取邮件缓存'));
    });
    if (revision !== cacheRevision) return null;
    if (!stored || !Array.isArray(stored.messages) || !Number.isFinite(stored.loadedAt)) return null;
    if (Date.now() - stored.loadedAt > MAIL_CACHE_TTL_MS) {
      await deleteStoredKey(database, key);
      return null;
    }
    const entry = {
      messages: mergeMailMessages(
        [],
        filterRemovedAccountMail(namespace, stored.messages),
        Number(windowMinutes),
      ),
      loadedAt: stored.loadedAt,
      completeThrough: mailCompleteThrough(stored.completeThrough),
    };
    memoryCache.set(key, entry);
    return entry;
  } catch {
    // IndexedDB can be unavailable in private browsing or on a full disk. The
    // in-memory cache still works for the current application session.
    return null;
  }
}

async function pruneDatabase(database: IDBDatabase): Promise<void> {
  const stored = await new Promise<StoredMailCacheEntry[]>((resolve, reject) => {
    const request = database.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll();
    request.onsuccess = () => resolve((request.result as StoredMailCacheEntry[]) ?? []);
    request.onerror = () => reject(request.error ?? new Error('无法检查邮件缓存'));
  });
  const expiredBefore = Date.now() - MAIL_CACHE_TTL_MS;
  const retained = stored
    .filter((entry) => entry.loadedAt >= expiredBefore)
    .sort((left, right) => right.accessedAt - left.accessedAt)
    .slice(0, MAIL_CACHE_MAX_ENTRIES);
  const keep = new Set(retained.map((entry) => entry.key));
  const remove = stored.filter((entry) => !keep.has(entry.key));
  if (remove.length === 0) return;
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    for (const entry of remove) store.delete(entry.key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('无法整理邮件缓存'));
    transaction.onabort = () => reject(transaction.error ?? new Error('邮件缓存整理已中止'));
  });
}

export async function writeMailCache(windowMinutes: string, entry: MailCacheEntry): Promise<void> {
  const namespace = getApiCacheNamespace();
  const key = mailCacheStorageKey(namespace, windowMinutes);
  const revision = cacheRevision;
  memoryCache.set(key, { ...entry, messages: filterRemovedAccountMail(namespace, entry.messages) });
  try {
    const database = await openDatabase();
    if (revision !== cacheRevision) return;
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).put({
        key,
        namespace,
        windowMinutes,
        accessedAt: Date.now(),
        ...entry,
        messages: filterRemovedAccountMail(namespace, entry.messages),
      } satisfies StoredMailCacheEntry);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('无法写入邮件缓存'));
      transaction.onabort = () => reject(transaction.error ?? new Error('邮件缓存写入已中止'));
    });
    await pruneDatabase(database);
  } catch {
    // Cache persistence must never make a successful IMAP refresh look failed.
  }
}

/** Remove one account from all mail windows in this backend/key namespace. */
export async function forgetAccountMail(accountId: string, namespace: string): Promise<void> {
  const prefix = mailCacheStorageKey(namespace, '');
  const removed = removedAccounts.get(namespace) ?? new Set<string>();
  removed.add(accountId);
  removedAccounts.set(namespace, removed);
  for (const [key, entry] of memoryCache) {
    if (key.startsWith(prefix)) {
      memoryCache.set(key, { ...entry, messages: entry.messages.filter((m) => m.accountId !== accountId) });
    }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<AccountMailRemoval>(ACCOUNT_MAIL_REMOVED_EVENT, { detail: { accountId, namespace } }),
    );
  }
  if (typeof indexedDB === 'undefined') return;
  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const request = transaction.objectStore(STORE_NAME).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const entry = cursor.value as StoredMailCacheEntry;
      if (entry.namespace === namespace && Array.isArray(entry.messages)) {
        const messages = entry.messages.filter((m) => m.accountId !== accountId);
        if (messages.length !== entry.messages.length) cursor.update({ ...entry, messages });
      }
      cursor.continue();
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('无法清理账户邮件缓存'));
    transaction.onabort = () => reject(transaction.error ?? new Error('账户邮件缓存清理已中止'));
  });
}

export async function clearMailCache(): Promise<void> {
  cacheRevision++;
  removedAccounts.clear();
  memoryCache.clear();
  try {
    const database = await openDatabase();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, 'readwrite');
      transaction.objectStore(STORE_NAME).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('无法清除邮件缓存'));
      transaction.onabort = () => reject(transaction.error ?? new Error('邮件缓存清除已中止'));
    });
  } catch {
    // Clearing the in-memory cache is still useful when IndexedDB is unavailable.
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener(CLEAR_PRIVATE_CACHE_EVENT, () => void clearMailCache());
}
