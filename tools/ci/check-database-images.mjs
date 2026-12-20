#!/usr/bin/env node
// Checks that Docker Hub holds each image of the database catalogue (ADR 0038, section 2) under its
// digest, for amd64 and arm64, and that it is the version and the release its tag says: servers pull
// by digest alone. Usage: check-database-images.mjs
//
// A digest that is gone, lacks an architecture or is another version fails. Any other answer of
// Docker Hub, or none, says nothing about the images: after three attempts it leaves a warning, and
// the next run checks again. The catalogue is TypeScript: Node 22.18 and later read its types away.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { ENGINES } from '../../apps/api/src/modules/data/domain/engine-catalogue.ts';

const PLATFORMS = ['linux/amd64', 'linux/arm64'];
/** A Docker official image pinned by its tag, a version and the release of its base, and digest. */
const OFFICIAL_IMAGE = /^([a-z0-9]+):([0-9.]+)-([a-z]+[0-9]*)@(sha256:[0-9a-f]{64})$/;
const ACCEPT =
  'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json';

export function catalogueImages() {
  return ENGINES.flatMap(({ versions }) => versions.map(({ image }) => image));
}

/** What is wrong with the image, `failed: false` when nothing could be learnt; undefined when fine. */
export async function checkImage(
  image,
  { fetch = globalThis.fetch, delays = [2000, 10_000] } = {},
) {
  const [, name, version, release, digest] = OFFICIAL_IMAGE.exec(image) ?? [];
  if (!name) return { failed: true, message: `${image} is not pinned by tag and digest` };
  let silence;
  for (const delay of [0, ...delays]) {
    await sleep(delay);
    try {
      const response = await manifest(fetch, `library/${name}`, digest);
      if (response.status === 404)
        return { failed: true, message: `${image} is not on Docker Hub` };
      if (response.ok) {
        const why = problem(Buffer.from(await response.arrayBuffer()), {
          version,
          release,
          digest,
        });
        return why && { failed: true, message: `${image} ${why}` };
      }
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
  const { token } = granted.ok ? await granted.json() : {};
  if (!token) throw new Error(`gave no token (${granted.status})`);
  return request(`https://registry-1.docker.io/v2/${repository}/manifests/${digest}`, {
    Accept: ACCEPT,
    Authorization: `Bearer ${token}`,
  });
}

/** What is wrong with the index Docker Hub answered, or undefined. */
function problem(body, { version, release, digest }) {
  if (`sha256:${createHash('sha256').update(body).digest('hex')}` !== digest)
    return 'is not the content of its digest';
  let index;
  try {
    index = JSON.parse(body.toString('utf8'));
  } catch {
    return 'is not an image index';
  }
  const images = PLATFORMS.map((name) =>
    (index.manifests ?? []).find(({ platform: p }) => `${p?.os}/${p?.architecture}` === name),
  );
  const missing = PLATFORMS.filter((_, position) => !images[position]);
  if (missing.length) return `has no ${missing.join(', ')}`;
  // What Docker's official images say of themselves: `18.7` or `18.7-bookworm`, on
  // `debian:bookworm-slim`. MySQL's count the rebuilds of a version, `9.7.4.1`, and its tag names the
  // system too: `oraclelinux9`, on `oraclelinux:9-slim`.
  const same = images.every(({ annotations }) => {
    const said = annotations?.['org.opencontainers.image.version']?.split('-')[0];
    const [system, base] = annotations?.['org.opencontainers.image.base.name']?.split(/[:-]/) ?? [];
    const versioned = said === version || said?.startsWith(`${version}.`);
    return versioned && (base === release || `${system}${base}` === release);
  });
  return same ? undefined : `is not ${version}-${release}`;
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
  if (!(await checkImages(catalogueImages()))) process.exitCode = 1;
}
