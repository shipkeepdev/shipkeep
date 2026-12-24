import { isIP } from 'node:net';

import { LEGAL_VERSION, Secret } from '@shipkeep/domain';
import { z } from 'zod';

import { parsePrivateNetworks } from '../net/private-networks';

const nodeEnv = z.enum(['development', 'test', 'production']).default('development');

const port = z.coerce.number().int().min(1).max(65535);

const httpUrl = z.url({ protocol: /^https?$/ });

/**
 * Whom the API trusts for forwarding headers: nobody, its own loopback, or one address. One address
 * is the gateway of the control plane's Compose network on a single machine, through which the
 * host's Caddy reaches it (ADR 0021). Never a range or a list.
 */
const trustProxy = z.union([
  z.enum(['none', 'loopback']),
  z.string().refine((value) => isIP(value) !== 0, 'must be none, loopback or one IP address'),
]);

/**
 * Optional SMTP settings: empty counts as unset. A compose file cannot omit a variable, it can
 * only leave it empty (deploy/control-plane/compose.yml).
 */
const emptyAsUnset = (value: unknown): unknown => (value === '' ? undefined : value);

/**
 * The address of a legal document's version (ADR 0037, section 9), on the operator's site: never
 * the control plane's. Without credentials, so that it can be shown to anyone.
 */
const legalUrl = z.preprocess(
  emptyAsUnset,
  httpUrl
    .max(2048)
    .refine((value) => {
      const url = URL.parse(value);
      return url !== null && !url.username && !url.password;
    }, 'must be an address without credentials')
    .optional(),
);
const legalVersion = z.preprocess(
  emptyAsUnset,
  z
    .string()
    .regex(LEGAL_VERSION, '1 to 64 letters, digits, dots, dashes and underscores')
    .optional(),
);
const LEGAL_SETTINGS = [
  ['SHIPKEEP_TERMS_URL', 'SHIPKEEP_TERMS_VERSION'],
  ['SHIPKEEP_PRIVACY_URL', 'SHIPKEEP_PRIVACY_VERSION'],
  ['SHIPKEEP_DPA_URL', 'SHIPKEEP_DPA_VERSION'],
] as const;
/**
 * A limit of the installation (ADR 0037): a whole number from `min`, unset or empty for none. Each
 * is unlimited when unset, so an installation that sets none behaves as before.
 */
const limit = (min: number, max: number) =>
  z.preprocess(emptyAsUnset, z.coerce.number().int().min(min).max(max).optional());

const BYTE_UNITS: Readonly<Record<string, number>> = {
  '': 1,
  KiB: 1024,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
  TiB: 1024 ** 4,
};

/** A size in bytes, or with a binary unit (`512MiB`, `5GiB`), unset or empty for none. */
const byteLimit = z.preprocess(
  emptyAsUnset,
  z
    .string()
    .regex(/^\d{1,16}(KiB|MiB|GiB|TiB)?$/, 'must be a size such as 512MiB or 5GiB')
    .transform((value, context) => {
      const unit = /[KMGT]iB$/.exec(value)?.[0] ?? '';
      const bytes = Number(value.slice(0, value.length - unit.length)) * (BYTE_UNITS[unit] ?? 1);
      if (!Number.isSafeInteger(bytes)) {
        context.addIssue({ code: 'custom', message: 'is too large' });
        return z.NEVER;
      }
      return bytes;
    })
    .optional(),
);

const postgresUrl = z
  .string()
  .regex(/^postgres(ql)?:\/\//, 'must be a postgresql:// URL')
  .transform((value) => new Secret(value));

/**
 * Environment variables of the control plane. Parsed once at startup; the process refuses to
 * start when a value is missing or malformed. Values that embed credentials are wrapped in
 * `Secret` so they can never reach a log line (CLAUDE.md, rule 8).
 */
export const configSchema = z
  .object({
    NODE_ENV: nodeEnv,
    API_PORT: port.default(3000),
    TRUST_PROXY: trustProxy.default('none'),
    API_PUBLIC_URL: httpUrl
      .refine((value) => {
        const url = new URL(value);
        return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/';
      }, 'must be an origin without credentials, path, query or fragment')
      .default('http://localhost:3000'),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    /** Serve the interactive OpenAPI UI at /api/v1/docs. Off by default outside development. */
    OPENAPI_UI: z.stringbool().optional(),
    /** Built browser files; defaults to dist/apps/web/browser in production only. */
    WEB_DIST_DIR: z
      .string()
      .min(1)
      .max(4096)
      .refine((value) => !value.includes(String.fromCharCode(0)))
      .optional(),
    DATABASE_URL: postgresUrl,
    /** Key-encryption key file for envelope encryption (SPEC section 9). Used from task M2.1b. */
    SHIPKEEP_KEK_FILE: z.string().min(1),
    AGENT_GATEWAY_ADDR: z
      .string()
      .regex(/^[^\s:]+:\d{1,5}$/, 'must be host:port')
      .refine((value) => Number(value.split(':')[1]) <= 65535, 'port must be at most 65535')
      .default('0.0.0.0:7443'),
    AGENT_GATEWAY_SERVER_NAME: z.union([z.hostname(), z.ipv4(), z.ipv6()]).default('localhost'),
    /** Enrollment attempts one client network may make per minute (#346). */
    AGENT_ENROLLMENTS_PER_MINUTE: z.coerce.number().int().min(1).max(10_000).default(20),
    /**
     * The private IPv4 pool of the WireGuard mesh, a /24 of it per organization (ADR 0033). Set at
     * installation: it cannot change once servers are enrolled. The fleet module checks the rest.
     */
    SHIPKEEP_WIREGUARD_POOL: z
      .string()
      .regex(/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/, 'must be an IPv4 CIDR such as 10.210.0.0/16')
      .default('10.210.0.0/16'),
    /**
     * How organizations' WireGuard ranges relate (ADR 0037): `unique` in the installation, or
     * `per-organization`, repeated across organizations, for a shared control plane that holds
     * more organizations than the pool has ranges. The way back to `unique` is closed once two
     * ranges repeat.
     */
    SHIPKEEP_WIREGUARD_RANGES: z.preprocess(
      emptyAsUnset,
      z.enum(['unique', 'per-organization']).default('unique'),
    ),
    /**
     * The private IPv4 pool of container addresses, a /21 of it per server (ADR 0034). Set at
     * installation: it cannot change once servers are enrolled. Unset, the fleet module takes
     * 10.216.0.0/13 when it fits beside the WireGuard pool, and checks the rest. `off` turns the
     * private network off.
     */
    SHIPKEEP_CONTAINER_POOL: z.preprocess(
      emptyAsUnset,
      z
        .string()
        .regex(
          /^(off|\d{1,3}(\.\d{1,3}){3}\/\d{1,2})$/,
          'must be an IPv4 CIDR such as 10.216.0.0/13, or off',
        )
        .optional(),
    ),
    /**
     * Where logs are written and read (ADR 0029). Unset, Welcome tells agents not to ship any.
     */
    VICTORIALOGS_URL: z.preprocess(emptyAsUnset, httpUrl.optional()),
    /**
     * Where metrics are written and read (ADR 0024). Unset, the stream tells agents not to send
     * any, and the metric routes answer that none are kept.
     */
    VICTORIAMETRICS_URL: z.preprocess(emptyAsUnset, httpUrl.optional()),
    REGISTRY_URL: httpUrl.default('http://localhost:5000'),
    /**
     * The private networks a backup target's storage may be on (ADR 0038, section 6), beside every
     * public address: `192.168.10.0/24,10.0.0.5/32`. Unset, none. Never the loopback or link-local
     * addresses. The servers have a setting of their own: the control plane alone opens nothing.
     */
    SHIPKEEP_BACKUP_PRIVATE_NETWORKS: z.preprocess(
      emptyAsUnset,
      z
        .string()
        .max(2048)
        .transform((value, context) => {
          const networks = parsePrivateNetworks(value);
          if (networks) return networks;
          context.addIssue({
            code: 'custom',
            message: 'must list private networks such as 192.168.10.0/24,10.0.0.5/32',
          });
          return z.NEVER;
        })
        .optional(),
    ),
    /**
     * Quotas per organization (ADR 0037, section 6), each unlimited when unset; an organization's
     * own override replaces it. Servers enrolled; images in the registry; log bytes a UTC day;
     * deployments an hour, rollbacks not counted; API requests a minute.
     */
    SHIPKEEP_QUOTA_SERVERS: limit(0, 1_000_000),
    SHIPKEEP_QUOTA_REGISTRY: byteLimit,
    SHIPKEEP_QUOTA_LOGS_PER_DAY: byteLimit,
    SHIPKEEP_QUOTA_DEPLOYMENTS_PER_HOUR: limit(0, 1_000_000),
    // At least one: a setting never closes an organization's API to its own members.
    SHIPKEEP_QUOTA_API_REQUESTS_PER_MINUTE: limit(1, 1_000_000),
    /**
     * Abuse limits (ADR 0037, section 7), unlimited when unset: the organizations an account may
     * own, unless its own override says otherwise, and the organizations one client network (an
     * IPv4 address or an IPv6 /64) may create in a day.
     */
    SHIPKEEP_MAX_OWNED_ORGANIZATIONS: limit(0, 1_000_000),
    SHIPKEEP_ORGANIZATIONS_PER_NETWORK_PER_DAY: limit(1, 1_000_000),
    /**
     * Where the public key of the registry's tokens is written, for Distribution's
     * `auth.token.jwks` (ADR 0030). Unset, it is written nowhere.
     */
    REGISTRY_JWKS_FILE: z.preprocess(
      emptyAsUnset,
      z
        .string()
        .min(1)
        .max(4096)
        .refine((value) => value.startsWith('/') && !value.includes(String.fromCharCode(0)))
        .optional(),
    ),
    /**
     * The token an external monitor sends to read GET /api/v1/health/components (ADR 0037).
     * Unset or empty, that route does not exist. Hex, base64 or base64url, 32 to 256 characters:
     * `openssl rand -hex 32` makes one.
     */
    SHIPKEEP_MONITOR_TOKEN: z.preprocess(
      emptyAsUnset,
      z
        .string()
        .regex(/^[A-Za-z0-9._~+/=-]{32,256}$/, 'must be 32 to 256 letters, digits or ._~+/=-')
        .transform((value) => new Secret(value))
        .optional(),
    ),
    /**
     * Starts the control plane on hold (ADR 0028, section 3): it answers its health and nothing
     * else, refuses agents and runs no job. The agent sets it while it upgrades the control plane,
     * and nobody else has a reason to.
     */
    SHIPKEEP_HOLD: z.preprocess(
      emptyAsUnset,
      z
        .literal('upgrade')
        .optional()
        .transform((value) => value !== undefined),
    ),
    // Email is optional (ADR 0020). Without a host, accounts are created on the server.
    SMTP_HOST: z.preprocess(
      emptyAsUnset,
      z
        .string()
        .min(1)
        .max(253)
        .regex(/^[A-Za-z0-9.:-]+$/)
        .optional(),
    ),
    SMTP_PORT: port.default(465),
    SMTP_FROM: z.preprocess(emptyAsUnset, z.email().max(254).optional()),
    /** The sender's name next to the address: words, and nothing a mail header gives a meaning to. */
    SMTP_FROM_NAME: z.preprocess(
      emptyAsUnset,
      z
        .string()
        .max(64)
        .regex(/^[\p{L}\p{N}][\p{L}\p{N} .'&-]*$/u)
        .default('Shipkeep'),
    ),
    SMTP_USER: z.preprocess(emptyAsUnset, z.string().min(1).max(254).optional()),
    SMTP_PASSWORD: z.preprocess(
      emptyAsUnset,
      z
        .string()
        .min(1)
        .max(4096)
        .transform((value) => new Secret(value))
        .optional(),
    ),
    SMTP_CA_FILE: z.string().min(1).optional(),
    /**
     * Legal documents (ADR 0037, section 9): each an address and a version, set together. Unset,
     * nothing is asked: sign-up and organizations work as they always did.
     */
    SHIPKEEP_TERMS_URL: legalUrl,
    SHIPKEEP_TERMS_VERSION: legalVersion,
    SHIPKEEP_PRIVACY_URL: legalUrl,
    SHIPKEEP_PRIVACY_VERSION: legalVersion,
    SHIPKEEP_DPA_URL: legalUrl,
    SHIPKEEP_DPA_VERSION: legalVersion,
  })
  .superRefine((value, context) => {
    if (value.NODE_ENV === 'production' && new URL(value.API_PUBLIC_URL).protocol !== 'https:') {
      context.addIssue({
        code: 'custom',
        path: ['API_PUBLIC_URL'],
        message: 'must use HTTPS in production',
      });
    }
    if (value.SMTP_HOST && !value.SMTP_FROM)
      context.addIssue({
        code: 'custom',
        path: ['SMTP_FROM'],
        message: 'required when SMTP_HOST is configured',
      });
    if (Boolean(value.SMTP_USER) !== Boolean(value.SMTP_PASSWORD))
      context.addIssue({
        code: 'custom',
        path: ['SMTP_PASSWORD'],
        message: 'SMTP_USER and SMTP_PASSWORD must be configured together',
      });
    for (const [url, version] of LEGAL_SETTINGS) {
      if (Boolean(value[url]) !== Boolean(value[version]))
        context.addIssue({
          code: 'custom',
          path: [value[url] ? version : url],
          message: `${url} and ${version} must be configured together`,
        });
      const address = value[url];
      if (value.NODE_ENV === 'production' && address && URL.parse(address)?.protocol !== 'https:')
        context.addIssue({ code: 'custom', path: [url], message: 'must use HTTPS in production' });
    }
  });

export type RawConfig = z.input<typeof configSchema>;
export type ParsedConfig = z.output<typeof configSchema>;

/** Parses and validates raw environment variables. Throws a readable error listing every problem. */
export function parseConfig(env: Record<string, string | undefined>): ParsedConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map(
      (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
    );
    throw new Error(`invalid configuration: ${problems.join('; ')}`);
  }
  return result.data;
}
