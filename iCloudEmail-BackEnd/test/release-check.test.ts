import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchLatestRelease, isNewerVersion } from '../../iCloudEmail-FrontEnd/src/releaseCheck.js';

test('release comparison handles tags and missing version components', () => {
  assert.equal(isNewerVersion('v0.2.0', '0.1.0'), true);
  assert.equal(isNewerVersion('1.0', '0.9.9'), true);
  assert.equal(isNewerVersion('0.1.0', '0.1.0'), false);
  assert.equal(isNewerVersion('0.1.0', '0.2.0'), false);
  assert.equal(isNewerVersion('not-a-version', '0.1.0'), false);
});

test('the matching stable release is newer than a prerelease of the same version', () => {
  assert.equal(isNewerVersion('v0.3.0', '0.3.0-beta.1'), true);
  assert.equal(isNewerVersion('v0.3.0-rc.1', '0.3.0'), false);
  assert.equal(isNewerVersion('v0.3.0', '0.3.0'), false);
  assert.equal(isNewerVersion('v0.3.0', '0.4.0-beta.1'), false);
  assert.equal(isNewerVersion('v0.3.1', '0.3.0-rc.1'), true);
});

test('prerelease identifiers follow numeric and lexical precedence', () => {
  const versions = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
  ];
  for (let i = 1; i < versions.length; i++) {
    assert.equal(isNewerVersion(versions[i]!, versions[i - 1]!), true);
    assert.equal(isNewerVersion(versions[i - 1]!, versions[i]!), false);
  }
  assert.equal(isNewerVersion('1.0.0-rc.1', '1.0.0-rc.1'), false);
  assert.equal(isNewerVersion('1.0.0-beta.9007199254740993', '1.0.0-beta.9007199254740992'), true);
});

test('build metadata does not affect precedence and malformed suffixes do not create updates', () => {
  assert.equal(isNewerVersion('1.0.0+build.2', '1.0.0+build.1'), false);
  assert.equal(isNewerVersion('1.0.0+build.2', '1.0.0-rc.1+build.1'), true);
  assert.equal(isNewerVersion('1.0.1+build.2', '1.0.0+build.1'), true);
  assert.equal(isNewerVersion('1.0.1-', '1.0.0'), false);
  assert.equal(isNewerVersion('1.0.1-alpha..2', '1.0.0'), false);
  assert.equal(isNewerVersion('1.0.1-01', '1.0.0'), false);
  assert.equal(isNewerVersion('v1.0.1+!', '1.0.0'), false);
});

test('the release lookup offers the stable tag to an installed prerelease', async (t) => {
  const release = {
    tag_name: 'v0.3.0',
    name: 'Stable',
    html_url: 'https://example.invalid/releases/v0.3.0',
    published_at: '2026-08-31T12:00:00Z',
  };
  const lookup = t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://api.github.com/repos/LYH105/iCloudEmail-Lite/releases/latest');
    return new Response(JSON.stringify(release), { status: 200 });
  });
  const latest = await fetchLatestRelease();
  assert.equal(latest.version, '0.3.0');
  assert.equal(isNewerVersion(latest.version, '0.3.0-beta.1'), true);
  assert.equal(lookup.mock.callCount(), 1);
});
