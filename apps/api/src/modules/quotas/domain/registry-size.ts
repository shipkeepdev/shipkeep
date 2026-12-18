/** A content-addressed blob: an image's configuration or one of its layers. */
export interface Blob {
  readonly digest: string;
  readonly size: number;
}

const DIGEST = /^sha256:[a-f0-9]{64}$/;

/**
 * What a manifest names (ADR 0037, section 6): an image manifest its configuration and layers, an
 * index (or a Docker manifest list) the manifests it holds, a build's and its attestations'. What
 * is not a well-formed descriptor counts nothing: the registry's sizes are what the quota reads,
 * and a digest is never put in a URL unchecked.
 */
export function manifestParts(value: unknown): { blobs: Blob[]; children: string[] } {
  const blobs: Blob[] = [];
  const children: string[] = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { blobs, children };
  const manifest = value as Record<string, unknown>;
  if (Array.isArray(manifest['manifests'])) {
    for (const child of manifest['manifests']) {
      const descriptor = blob(child);
      if (descriptor) children.push(descriptor.digest);
    }
    return { blobs, children };
  }
  const config = blob(manifest['config']);
  if (config) blobs.push(config);
  if (Array.isArray(manifest['layers']))
    for (const layer of manifest['layers']) {
      const descriptor = blob(layer);
      if (descriptor) blobs.push(descriptor);
    }
  return { blobs, children };
}

function blob(value: unknown): Blob | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { digest, size } = value as Record<string, unknown>;
  if (typeof digest !== 'string' || !DIGEST.test(digest)) return undefined;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return undefined;
  return { digest, size };
}

/** The most manifests one organization's measure reads. */
export const MAX_MEASURED_MANIFESTS = 20_000;

/**
 * The bytes of an organization's images: each blob counted once, however many tags, releases or
 * applications share it. Reading stops past a bound of manifests, so a measure always ends.
 */
export class RegistryTally {
  private readonly seen = new Set<string>();
  private manifests = 0;
  private total = 0;

  constructor(private readonly maxManifests = MAX_MEASURED_MANIFESTS) {}

  get bytes(): number {
    return this.total;
  }

  add(blob: Blob): void {
    if (this.seen.has(blob.digest)) return;
    this.seen.add(blob.digest);
    this.total += blob.size;
  }

  /** Counts one manifest read; throws past the bound. */
  manifest(): void {
    this.manifests++;
    if (this.manifests > this.maxManifests)
      throw new Error('the organization has too many manifests to measure');
  }
}
