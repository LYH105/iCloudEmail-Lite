const LATEST_RELEASE_API = 'https://api.github.com/repos/LYH105/iCloudEmail-Lite/releases/latest';

export interface LatestRelease {
  version: string;
  name: string;
  url: string;
  publishedAt: string;
}

interface ParsedVersion {
  core: bigint[];
  prerelease: string[];
}

function parseVersion(version: string): ParsedVersion | null {
  // Preserve support for short numeric tags; use SemVer precedence for suffixes.
  const match = version
    .trim()
    .replace(/^v/i, '')
    .match(
      /^(\d+(?:\.\d+){0,3})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    );
  if (!match) return null;
  const prerelease = match[2]?.split('.') ?? [];
  if (prerelease.some((part) => /^0\d+$/.test(part))) return null;
  return { core: match[1]!.split('.').map((part) => BigInt(part)), prerelease };
}

/** True only when latest has strictly greater version precedence than current. */
export function isNewerVersion(latest: string, current: string): boolean {
  const left = parseVersion(latest);
  const right = parseVersion(current);
  if (!left || !right) return false;

  const length = Math.max(left.core.length, right.core.length);
  for (let index = 0; index < length; index++) {
    const a = left.core[index] ?? 0n;
    const b = right.core[index] ?? 0n;
    if (a !== b) return a > b;
  }

  // For equal core versions, a stable release outranks every prerelease.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return left.prerelease.length === 0 && right.prerelease.length > 0;
  }

  const count = Math.min(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < count; index++) {
    const a = left.prerelease[index]!;
    const b = right.prerelease[index]!;
    if (a === b) continue;
    const numericA = /^\d+$/.test(a);
    const numericB = /^\d+$/.test(b);
    if (numericA && numericB) return BigInt(a) > BigInt(b);
    if (numericA !== numericB) return !numericA;
    return a > b;
  }
  return left.prerelease.length > right.prerelease.length;
}

export async function fetchLatestRelease(signal?: AbortSignal): Promise<LatestRelease> {
  const response = await fetch(LATEST_RELEASE_API, {
    signal,
    cache: 'no-store',
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!response.ok) throw new Error(`GitHub 返回 ${response.status}`);
  const data = (await response.json()) as {
    tag_name?: unknown;
    name?: unknown;
    html_url?: unknown;
    published_at?: unknown;
  };
  if (
    typeof data.tag_name !== 'string' ||
    typeof data.html_url !== 'string' ||
    typeof data.published_at !== 'string'
  ) {
    throw new Error('GitHub Release 数据格式不正确');
  }
  return {
    version: data.tag_name.replace(/^v/i, ''),
    name: typeof data.name === 'string' && data.name ? data.name : data.tag_name,
    url: data.html_url,
    publishedAt: data.published_at,
  };
}
