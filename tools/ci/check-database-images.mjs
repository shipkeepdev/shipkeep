#!/usr/bin/env node
// Checks that Docker Hub holds each image of the database catalogue (ADR 0038, section 2) under its
// digest, for amd64 and arm64. Usage: check-database-images.mjs
//
// A digest that is gone, or that lacks an architecture, fails. A Docker Hub that does not answer, or
// limits the requests, says nothing about the images: after three attempts it leaves a warning, and
// the next run checks again. The catalogue is TypeScript: Node 22.18 and later read its types away.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const PLATFORMS = ['linux/amd64', 'linux/arm64'];
/** A Docker official image, pinned by tag and digest. */
const OFFICIAL_IMAGE = /^([a-z0-9]+):[A-Za-z0-9._-]+@(sha256:[0-9a-f]{64})$/;
const ACCEPT =
  'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json';

/** What is wrong with the image, `failed: false` when nothing could be learnt; undefined when fine. */
export async function checkImage(
  image,
  { fetch = globalThis.fetch, delays = [2000, 10_000] } = {},
) {
  const [, name, digest] = OFFICIAL_IMAGE.exec(image) ?? [];
  if (!name) return { failed: true, message: `${image} is not pinned by tag and digest` };
  let silence;
  for (const delay of [0, ...delays]) {
    await sleep(delay);
    try {
      const response = await manifest(fetch, `library/${name}`, digest);
      if (response.status !== 429 && response.status < 500)
        return await problem(image, digest, response);
      silence = `answered ${response.status}`;
    } catch (error) {
      silence = error instanceof Error ? error.message : 'failed';
    }
  }
  return { failed: false, message: `${image} was not checked: Docker Hub ${silence}` };
}

async function manifest(fetch, repository, digest) {
  const request = (url, headers) => fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  const scope = `service=registry.docker.io&scope=repository:${repository}:pull`;
  const granted = await request(`https://auth.docker.io/token?${scope}`);
  if (!granted.ok) return granted;
  const { token } = await granted.json();
  return request(`https://registry-1.docker.io/v2/${repository}/manifests/${digest}`, {
    Accept: ACCEPT,
    Authorization: `Bearer ${token}`,
  });
}

async function problem(image, digest, response) {
  const failed = (why) => ({ failed: true, message: `${image} ${why}` });
  if (!response.ok) return failed(`is not on Docker Hub: it answered ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  if (`sha256:${createHash('sha256').update(body).digest('hex')}` !== digest)
    return failed('is not the content of its digest');
  let index;
  try {
    index = JSON.parse(body.toString('utf8'));
  } catch {
    return failed('is not an image index');
  }
  const held = new Set(
    (index.manifests ?? []).map(({ platform }) => `${platform?.os}/${platform?.architecture}`),
  );
  const missing = PLATFORMS.filter((platform) => !held.has(platform));
  return missing.length ? failed(`has no ${missing.join(', ')}`) : undefined;
}

/** Checks each image, one line each, and answers whether none is wrong. */
export async function checkImages(images, { log = console.log, ...options } = {}) {
  if (images.length === 0) {
    log('::error::The database catalogue holds no image.');
    return false;
  }
  let right = true;
  for (const image of images) {
    const result = await checkImage(image, options);
    if (result?.failed) right = false;
    log(result ? `::${result.failed ? 'error' : 'warning'}::${result.message}` : `ok ${image}`);
  }
  return right;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { ENGINES } = await import('../../apps/api/src/modules/data/domain/engine-catalogue.ts');
  const images = ENGINES.flatMap(({ versions }) => versions.map(({ image }) => image));
  if (!(await checkImages(images))) process.exitCode = 1;
}
