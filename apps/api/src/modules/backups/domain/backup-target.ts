import { InvalidInputError, type Secret } from '@shipkeep/domain';

/**
 * Who removes old backups. `bucket`: the credentials cannot delete, so the bucket's own rules do
 * (ADR 0038, section 6).
 */
export const BACKUP_RETENTIONS = ['shipkeep', 'bucket'] as const;
export type BackupRetention = (typeof BACKUP_RETENTIONS)[number];

/** Where a target's objects are. It never changes: another place is another target. */
export interface BackupLocation {
  /** `https://host[:port][/path]`, without a trailing slash. */
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  /** Empty, or a folder path that ends with `/`. */
  readonly prefix: string;
  /** The bucket in the path of a request, rather than in its host name. */
  readonly pathStyle: boolean;
}
export type BackupLocationInput = BackupLocation;

/** The storage's credentials; the secret stays wrapped until a request is signed. */
export interface BackupCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: Secret;
}

/** A target's age key pair, hybrid post-quantum. The identity decrypts every backup of it. */
export interface BackupKeyPair {
  readonly recipient: string;
  readonly identity: Secret;
}

/** What the API shows of a target: never its credentials, never its identity. */
export interface BackupTarget extends BackupLocation {
  readonly id: string;
  readonly name: string;
  readonly retention: BackupRetention;
  readonly isDefault: boolean;
  /** The last characters of the access key id, or empty. */
  readonly accessKeyHint: string;
  /** Incremented each time the credentials are replaced. */
  readonly version: number;
  readonly recipient: string;
  readonly testedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** How many targets an organization has. The list returns them all. */
export const MAX_BACKUP_TARGETS = 20;

const HOST =
  /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/;
const PATH = /^(?:\/[A-Za-z0-9._~-]+)*$/;
const REGION = /^[a-z0-9-]{1,32}$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** No folder starts with a dot: a server refuses an archive's name that has one. */
const PREFIX = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*$/;
const MAX_ENDPOINT = 512;
const MAX_PREFIX = 255;
const MAX_NAME = 64;
/** Printable ASCII, apart from what separates the parts of an AWS signature header. */
const ACCESS_KEY_ID = /^[!-+\-.0-~]{1,128}$/;
const SECRET_ACCESS_KEY = /^[!-~]{1,512}$/;

/** Validates where a target is, and gives each value one form. Whether it may be reached is the
 * guarded transport's decision, at each connection. */
export function backupLocation(input: BackupLocationInput): BackupLocation {
  const endpoint = normalizedEndpoint(input.endpoint);
  if (!endpoint)
    throw new InvalidInputError(
      'invalid_backup_endpoint',
      'Give the endpoint as an https:// address without credentials, such as https://s3.fr-par.scw.cloud.',
    );
  if (!REGION.test(input.region))
    throw new InvalidInputError(
      'invalid_backup_region',
      'The region has 1 to 32 lower-case letters, digits or hyphens, such as fr-par or us-east-1.',
    );
  if (!BUCKET.test(input.bucket) || input.bucket.includes('..'))
    throw new InvalidInputError(
      'invalid_backup_bucket',
      'A bucket name has 3 to 63 lower-case letters, digits, dots or hyphens.',
    );
  const prefix =
    input.prefix === '' || input.prefix.endsWith('/') ? input.prefix : `${input.prefix}/`;
  if (prefix.length > MAX_PREFIX || !PREFIX.test(prefix))
    throw new InvalidInputError(
      'invalid_backup_prefix',
      'The folder is empty or a path such as shipkeep/, of letters, digits, dots, dashes and underscores. No part of it starts with a dot.',
    );
  return {
    endpoint,
    region: input.region,
    bucket: input.bucket,
    prefix,
    pathStyle: input.pathStyle,
  };
}

/** `origin[/path]`, or undefined when it is anything but a plain https address. */
function normalizedEndpoint(input: string): string | undefined {
  const text = input.trim();
  // URL parsing drops tabs and line breaks: refuse them before it does.
  if (text.length > MAX_ENDPOINT || !/^[!-~]+$/.test(text) || /[?#@\\%]/.test(text))
    return undefined;
  const url = URL.parse(text);
  if (url?.protocol !== 'https:' || !HOST.test(url.hostname)) return undefined;
  const path = url.pathname.replace(/\/$/, '');
  return PATH.test(path) ? `${url.origin}${path}` : undefined;
}

export function backupTargetName(input: string): string {
  const name = input.trim();
  if (!name || Array.from(name).length > MAX_NAME || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name))
    throw new InvalidInputError(
      'invalid_backup_target_name',
      'Use 1 to 64 characters without control or format characters.',
    );
  return name;
}

/** The messages name the rule, never the value. */
export function backupCredentials(accessKeyId: string, secretAccessKey: Secret): BackupCredentials {
  if (!ACCESS_KEY_ID.test(accessKeyId))
    throw new InvalidInputError(
      'invalid_backup_access_key',
      'The access key id has 1 to 128 printable characters, without spaces, commas or slashes.',
    );
  if (!SECRET_ACCESS_KEY.test(secretAccessKey.expose()))
    throw new InvalidInputError(
      'invalid_backup_secret_key',
      'The secret access key has 1 to 512 printable characters, without spaces.',
    );
  return { accessKeyId, secretAccessKey };
}

/** Enough to recognize a key among others, when the id is long enough to keep the rest. */
export function accessKeyHint(accessKeyId: string): string {
  return accessKeyId.length >= 16 ? accessKeyId.slice(-4) : '';
}

/**
 * Why a target did not pass its test, in fixed words: the storage's own answer may quote the
 * request, so it is never repeated. Each one is the suffix of the error's code.
 */
const TEST_FAILURES = {
  address_refused:
    'This endpoint is not at a public address. A storage on a private network needs the operator of this installation to open it.',
  unreachable:
    'The storage does not answer over HTTPS at this endpoint: check its name, its port and its network.',
  certificate_refused:
    'The certificate of the storage is not trusted, has expired or is for another name.',
  redirected:
    'The storage answers with a redirection, which is not followed: check the endpoint and the region.',
  credentials_refused:
    'The storage refused this access key: check the key id, the secret and the region.',
  bucket_not_found: 'The storage has no bucket of this name: check the bucket and the region.',
  multipart_refused:
    'The storage does not accept uploads in several parts, which every backup needs.',
  write_refused:
    'This access key may not write in this folder of the bucket: allow it s3:PutObject there.',
  list_refused:
    'This access key may not list the uploads it started in this folder of the bucket: allow it s3:ListMultipartUploadParts there, and s3:ListBucketMultipartUploads on the bucket.',
  abort_refused:
    'This access key may not give up an upload it started in this folder of the bucket: allow it s3:AbortMultipartUpload there.',
  read_refused:
    'This access key may not read what it wrote in this folder of the bucket: allow it s3:GetObject there.',
  delete_refused:
    'This access key may not delete what it wrote in this folder of the bucket: allow it s3:DeleteObject there, or leave the retention to the bucket.',
  content_changed: 'The storage did not give back what was written to it.',
  storage_failed: 'The storage answered with an error: try again, or check its own status.',
} as const;
export type BackupTestFailure = keyof typeof TEST_FAILURES;

export class BackupTargetTestError extends InvalidInputError {
  constructor(readonly failure: BackupTestFailure) {
    super(`backup_target_${failure}`, TEST_FAILURES[failure]);
  }
}
