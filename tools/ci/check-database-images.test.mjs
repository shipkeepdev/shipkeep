// Run with: node --test tools/ci/check-database-images.test.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { checkImage, checkImages } from './check-database-images.mjs';

const platform = (architecture, os = 'linux') => ({ platform: { os, architecture } });
const index = (...manifests) => JSON.stringify({ schemaVersion: 2, manifests });
const both = index(platform('amd64'), platform('arm64'), platform('unknown', 'unknown'));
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
  const amd64 = index(platform('amd64'), platform('arm64', 'windows'));
  const single = JSON.stringify({ schemaVersion: 2, config: {}, layers: [] });
  for (const [answer, image, problem] of [
    [() => new Response('{}', { status: 404 }), pinned(both), /answered 404/],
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

test('refuses an image that is not an official one pinned by tag and digest', async () => {
  for (const image of ['postgres:18', `postgres@${digestOf(both)}`, `evil.example/${pinned(both)}`])
    assert.match((await checkImage(image, {})).message, /not pinned by tag and digest/);
});

test('says nothing about the image when Docker Hub does not answer', async () => {
  for (const answer of [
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
