import type { LibraryMessage, MailLibraryResult } from '../../types';

export const MAIL_CACHE_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAIL_CACHE_MAX_ENTRIES = 8;
export const MAIL_CACHE_MAX_MESSAGES = 3_000;
const INCREMENTAL_OVERLAP_MINUTES = 3;

/** Legacy cache timestamps recorded successful HTTP requests, not complete pulls. */
export function mailCompleteThrough(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function mailRefreshSpan(
  windowMinutes: number,
  completeThrough: number | null,
  now = Date.now(),
): number {
  if (completeThrough === null || !Number.isFinite(completeThrough) || completeThrough > now) {
    return windowMinutes;
  }
  return Math.min(windowMinutes, Math.ceil((now - completeThrough) / 60_000) + INCREMENTAL_OVERLAP_MINUTES);
}

/** Advance the shared time watermark only when every attempted account succeeded. */
export function mailRefreshCompletion(
  previous: number | null,
  requestedAt: number,
  result: Pick<MailLibraryResult, 'attemptedAccounts' | 'failedAccounts'>,
): { completeThrough: number | null; error: string } {
  const { attemptedAccounts, failedAccounts } = result;
  if (
    typeof attemptedAccounts !== 'number' ||
    !Number.isSafeInteger(attemptedAccounts) ||
    attemptedAccounts < 0 ||
    typeof failedAccounts !== 'number' ||
    !Number.isSafeInteger(failedAccounts) ||
    failedAccounts < 0 ||
    failedAccounts > attemptedAccounts
  ) {
    return { completeThrough: previous, error: '后端未提供完整刷新状态' };
  }
  if (failedAccounts > 0) {
    return {
      completeThrough: previous,
      error: `${attemptedAccounts} 个账户中有 ${failedAccounts} 个刷新失败`,
    };
  }
  return { completeThrough: requestedAt, error: '' };
}

export function mailMessageKey(message: LibraryMessage): string {
  return `${message.accountId}:${message.uid}:${message.alias}`;
}

export function mailCacheStorageKey(namespace: string, windowMinutes: string): string {
  return `${namespace}:${windowMinutes}`;
}

function messageTime(message: LibraryMessage): number {
  const timestamp = new Date(message.date).getTime();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

/** Merge newly fetched mail into a bounded, newest-first window. */
export function mergeMailMessages(
  existing: LibraryMessage[],
  fetched: LibraryMessage[],
  windowMinutes: number,
  now = Date.now(),
): LibraryMessage[] {
  const cutoff = now - windowMinutes * 60_000;
  const byKey = new Map(existing.map((message) => [mailMessageKey(message), message]));
  for (const message of fetched) byKey.set(mailMessageKey(message), message);

  return [...byKey.values()]
    .filter((message) => {
      const timestamp = messageTime(message);
      return timestamp === 0 || timestamp >= cutoff;
    })
    .sort((left, right) => messageTime(right) - messageTime(left))
    .slice(0, MAIL_CACHE_MAX_MESSAGES);
}
