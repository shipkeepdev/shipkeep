// Run with: node --test tools/ci/check-database-images.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { catalogueImages, checkImage, checkImages } from './check-database-images.mjs';

/** A platform's image, as Docker's official images describe themselves in an index. */
const platform = (
  architecture,
  { os = 'linux', version = '18.7', release = 'trixie', base = `debian:${release}-slim` } = {},
) => ({
  platform: { os, architecture },
  annotations: {
    'org.opencontainers.image.version': version,
    'org.opencontainers.image.base.name': base,
  },
});
const index = (...manifests) => JSON.stringify({ schemaVersion: 2, manifests });
const both = index(platform('amd64'), platform('arm64'), platform('unknown', { os: 'unknown' }));
const digestOf = (body) => `sha256:${createHash('sha256').update(body).digest('hex')}`;
const pinned = (body) => `postgres:18.7-trixie@${digestOf(body)}`;

/** Docker Hub answering `manifest` for every manifest, and a token; counts the requests. */
function hub(manifest) {
  const requests = [];
  const fetch = (url, options) => {
    requests.push({ url, authorization: options.headers?.Authorization });
    if (url.startsWith('https://auth.docker.io/'))
      return Promise.resolve(new Response(JSON.stringify({ token: 'fake-token' })));
    return Promise.resolve(manifest(requests.length));
  };
  return { requests, options: { fetch, delays: [0, 0] } };
}

test('accepts an image present for both architectures', async () => {
  const { requests, options } = hub(() => new Response(both));
  assert.equal(await checkImage(pinned(both), options), undefined);
  assert.deepEqual(requests.at(-1), {
    url: `https://registry-1.docker.io/v2/library/postgres/manifests/${digestOf(both)}`,
    authorization: 'Bearer fake-token',
  });
});

test('refuses a digest that is gone, or lacks an architecture', async () => {
  const amd64 = index(platform('amd64'), platform('arm64', { os: 'windows' }));
  const single = JSON.stringify({ schemaVersion: 2, config: {}, layers: [] });
  for (const [answer, image, problem] of [
    [() => new Response('{}', { status: 404 }), pinned(both), /is not on Docker Hub/],
    [() => new Response(amd64), pinned(amd64), /no linux\/arm64/],
    [() => new Response(single), pinned(single), /no linux\/amd64, linux\/arm64/],
    [() => new Response(both), pinned(amd64), /not the content of its digest/],
    [() => new Response('not json'), pinned('not json'), /not an image index/],
  ]) {
    const result = await checkImage(image, hub(answer).options);
    assert.equal(result?.failed, true);
    assert.match(result.message, problem);
  }
});

test('refuses the digest of another version or Debian release than its tag says', async () => {
  const of = (options) => index(platform('amd64'), platform('arm64', options));
  for (const body of [
    of({ version: '17.12' }),
    of({ version: '18.6' }),
    of({ release: 'bookworm' }),
    of({ version: null }),
    index({ platform: { os: 'linux', architecture: 'amd64' } }, platform('arm64')),
  ]) {
    const result = await checkImage(pinned(body), hub(() => new Response(body)).options);
    assert.equal(result?.failed, true);
    assert.match(result.message, /is not 18\.7-trixie/);
  }
  // Another release than the official default is in the version too.
  const bookworm = index(
    platform('amd64', { version: '18.7-bookworm', release: 'bookworm' }),
    platform('arm64', { version: '18.7-bookworm', release: 'bookworm' }),
  );
  const image = `postgres:18.7-bookworm@${digestOf(bookworm)}`;
  assert.equal(await checkImage(image, hub(() => new Response(bookworm)).options), undefined);
});

test('reads what the images of MySQL and MariaDB say of themselves', async () => {
  for (const [tag, said, wrong] of [
    [
      'mysql:9.7.4-oraclelinux9',
      { version: '9.7.4.1', base: 'oraclelinux:9-slim' },
      [
        { version: '9.7.40', base: 'oraclelinux:9-slim' },
        { version: '9.7.3.2', base: 'oraclelinux:9-slim' },
        { version: '9.7.4.1', base: 'oraclelinux:10-slim' },
        { version: '9.7.4.1', base: 'debian:9-slim' },
      ],
    ],
    [
      'mariadb:12.3.4-noble',
      { version: '12.3.4-noble', base: 'ubuntu:noble' },
      [
        { version: '12.3.3-noble', base: 'ubuntu:noble' },
        { version: '12.3.4-noble', base: 'ubuntu:resolute' },
      ],
    ],
  ]) {
    const body = (options) => index(platform('amd64', options), platform('arm64', options));
    const check = (text) =>
      checkImage(`${tag}@${digestOf(text)}`, hub(() => new Response(text)).options);
    assert.equal(await check(body(said)), undefined);
    for (const other of wrong) assert.match((await check(body(other)))?.message, /is not /);
  }
});

test('refuses an image that is not an official one pinned by tag and digest', async () => {
  for (const image of ['postgres:18', `postgres@${digestOf(both)}`, `evil.example/${pinned(both)}`])
    assert.match((await checkImage(image, {})).message, /not pinned by tag and digest/);
});

test('says nothing about the image when Docker Hub does not answer', async () => {
  for (const answer of [
    () => new Response('', { status: 401 }),
    () => new Response('', { status: 403 }),
    () => new Response('', { status: 429 }),
    () => new Response('', { status: 503 }),
    () => {
      throw new TypeError('fetch failed');
    },
  ]) {
    const { requests, options } = hub(answer);
    const result = await checkImage(pinned(both), options);
    assert.equal(result?.failed, false);
    // Tried three times, each with a new token.
    assert.equal(requests.length, 6);
  }
});

test('blames the token service, not the image, when it gives no token', async () => {
  for (const token of [new Response('', { status: 403 }), new Response('{}')]) {
    const asked = [];
    const fetch = (url) => {
      asked.push(url);
      return Promise.resolve(token.clone());
    };
    const result = await checkImage(pinned(both), { fetch, delays: [] });
    assert.equal(result?.failed, false);
    assert.match(result.message, /gave no token/);
    assert.equal(asked.length, 1);
  }
});

test('tries again after an answer that says nothing', async () => {
  const { options } = hub((request) =>
    request < 4 ? new Response('', { status: 502 }) : new Response(both),
  );
  assert.equal(await checkImage(pinned(both), options), undefined);
});

test('fails for a wrong image only, and for an empty catalogue', async () => {
  const lines = [];
  const log = (line) => lines.push(line);
  const run = (images, answer) => checkImages(images, { ...hub(answer).options, log });
  assert.equal(await run([pinned(both)], () => new Response(both)), true);
  assert.equal(await run([pinned(both)], () => new Response('', { status: 429 })), true);
  assert.match(lines.at(-1), /^::warning::/);
  assert.equal(await run([pinned(both)], () => new Response('', { status: 404 })), false);
  assert.match(lines.at(-1), /^::error::/);
  assert.equal(await run([], () => new Response(both)), false);
});

test('Renovate finds every image of the catalogue, and never proposes another major', () => {
  const { customManagers, packageRules } = JSON.parse(readFileSync('renovate.json', 'utf8'));
  const file = 'apps/api/src/modules/data/domain/engine-catalogue.ts';
  const manager = customManagers.find(({ managerFilePatterns }) =>
    managerFilePatterns.some((pattern) => new RegExp(pattern.slice(1, -1)).test(file)),
  );
  const source = readFileSync(file, 'utf8');
  const found = manager.matchStrings.flatMap((pattern) =>
    [...source.matchAll(new RegExp(pattern, 'g'))].map(
      ({ groups }) => `${groups.depName}:${groups.currentValue}@${groups.currentDigest}`,
    ),
  );
  const images = catalogueImages();
  assert.ok(images.length > 0);
  assert.deepEqual(found, images);
  assert.ok(
    packageRules.some(
      ({ matchFileNames, matchUpdateTypes, enabled }) =>
        matchFileNames?.includes(file) && matchUpdateTypes?.includes('major') && enabled === false,
    ),
  );
});
