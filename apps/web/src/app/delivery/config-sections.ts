import { type ShipkeepConfig } from '@shipkeep/config-schema';

import { type Block, type Cell, type CellInput, type FieldItem } from '../dashboard/screen-model';
import { AMBER, GREEN, GREY, RED, replicaStatus } from '../dashboard/format';
import { type SectionCopy } from './application-design';
import {
  type DomainReach,
  type DomainStatus,
  type Release,
  type Replica,
  type SecretMetadata,
} from './delivery-api';

export interface SectionData {
  readonly config: Partial<ShipkeepConfig>;
  readonly configSha: string;
  readonly release: Release | undefined;
  readonly secrets: readonly SecretMetadata[];
  readonly domains: readonly DomainStatus[];
  /** What the last check from the internet said of them, empty before one. */
  readonly reach?: readonly DomainReach[];
  readonly replicas: readonly Replica[];
  /** When the page reads the data, to count the days a certificate has left. */
  readonly now: Date;
}

const YML = 'shipkeep.yml';
/**
 * What a limit left out of `resources` means (SPEC 2.2). Fixed texts, so that they can be
 * translated; the test compares them with `DEFAULT_RESOURCES`.
 */
export const DEFAULT_LIMIT_TEXT = {
  cpu: '1 CPU (default)',
  memory: '512Mi (default)',
  disk: '1Gi (default)',
} as const;
const field = (l: string, v: string | undefined, extra: Partial<FieldItem> = {}): FieldItem => ({
  l,
  v: v === undefined || v === '' ? '—' : v,
  tag: YML,
  ...extra,
});
const words = (command: readonly string[] | undefined) => command?.join(' ');
const mono = (t: string, fg?: string): CellInput => ({ t, mono: true, ...(fg ? { fg } : {}) });
const state = (t: string, color: string): Cell => ({ t, fg: color, dot: color });
/** What the agent last saw of a replica, or that it has not reported yet. */
function observed(replica: Replica): Cell {
  const status = replicaStatus(replica);
  return status
    ? { ...state(status.label, status.color), pulse: status.pulse }
    : { t: 'not reported yet', dim: true };
}
const note = (text: string): Block => ({ type: 'note', text });

/**
 * Whether a domain reaches a server running the application, in words (PLAN M3.6b1). A failed
 * lookup and servers without declared addresses are both "cannot tell", with the reason.
 * A server that nobody reaches from the internet says so first (#973).
 */
export function domainMatch(domain: DomainStatus, reach: readonly DomainReach[] = []): CellInput {
  if (reach.some(({ hostname, state }) => hostname === domain.hostname && state === 'closed'))
    return state('a server closed to the internet', AMBER);
  switch (domain.match) {
    case 'serving':
      return state('a server running it', GREEN);
    case 'partial':
      return state('partly a server running it', AMBER);
    case 'elsewhere':
      return state('no server running it', RED);
    case 'not_running':
      return state('no server runs it yet', GREY);
    default:
      return state(
        domain.status === 'unknown' ? 'cannot tell yet' : 'cannot tell: address not set',
        AMBER,
      );
  }
}

const DAY_MS = 86_400_000;
/** Caddy renews a certificate about 30 days before it expires: less than this means it failed. */
export const RENEWAL_LATE_DAYS = 21;
const URGENT_DAYS = 7;

/**
 * The certificate the servers serve for a domain, as days left (PLAN M3.6b2): green while renewal
 * is on time, amber once it is late, red in the last week and after expiry. A test address is
 * served in plain HTTP and never has one (ADR 0039).
 */
export function certificateState(domain: DomainStatus, now: Date): CellInput {
  if (!domain.https) return state('not encrypted', AMBER);
  const certificate = domain.certificate;
  // No reading in the last hour: none issued yet, or no server reported it recently.
  if (!certificate) return state('no recent reading', GREY);
  const days = Math.floor((Date.parse(certificate.notAfter) - now.getTime()) / DAY_MS);
  if (days < 0) return state('expired', RED);
  if (days === 0) return state('expires today', RED);
  if (days === 1) return state('expires tomorrow', RED);
  if (days < URGENT_DAYS) return { ...state('expires in {n} days', RED), values: { n: days } };
  if (days < RENEWAL_LATE_DAYS)
    return { ...state('renewal late, {n} days left', AMBER), values: { n: days } };
  return { ...state('{n} days left', GREEN), values: { n: days } };
}

/**
 * The application settings of the design, filled from the current shipkeep.yml and the API. They
 * are read-only here: the configuration changes through the shipkeep.yml section, so that the file
 * stays the single source of truth (product principle 2).
 */
export function configSection(key: string, data: SectionData): SectionCopy | null {
  const { config } = data;
  switch (key) {
    case 'general':
      return {
        title: 'General',
        desc: 'Identity and build of the application. Every value comes from its shipkeep.yml.',
        blocks: [
          {
            type: 'fields',
            items: [
              field('Name', config.name, { h: 'Unique within the environment' }),
              field('Build', config.build?.type, { h: 'Dockerfile, Railpack, Nixpacks or image' }),
              field('Exposed port', config.run?.port.toString()),
              field('Start command', words(config.run?.command), { h: 'Empty: the image default' }),
              field('Release command', words(config.release?.command), {
                h: 'Runs once before switchover',
              }),
              field('Deploy strategy', config.deploy?.strategy ?? 'rolling'),
            ],
          },
        ],
      };
    case 'source':
      return {
        title: 'Source',
        desc: 'Where the image comes from: a registry, or a build of its repository.',
        blocks: [
          {
            type: 'fields',
            items: [
              field(
                'Provider',
                config.build?.type === 'image' ? 'Container image' : 'Repository build',
                {
                  mono: false,
                },
              ),
              field('Image', config.build?.image),
              field('Build context', config.build?.context),
              field('Dockerfile', config.build?.dockerfile),
              field('Stage', config.build?.target),
              { l: 'Running digest', v: data.release?.imageDigest ?? '—', mono: true },
              { l: 'Configuration version', v: data.configSha.slice(0, 12), mono: true },
            ],
          },
        ],
      };
    case 'domains':
      return {
        title: 'Domains',
        desc: "Automatic HTTPS via Let's Encrypt once the domain points at the server.",
        blocks: data.domains.length
          ? [
              {
                type: 'table',
                // The answer comes second, so it stays visible on a phone before the table scrolls.
                cols: 'minmax(0,1.2fr) minmax(0,1.5fr) minmax(0,1.3fr) minmax(0,0.8fr) minmax(0,1fr)',
                heads: ['Domain', 'Points at', 'Certificate', 'DNS', 'Addresses'],
                rows: data.domains.map((domain) => [
                  mono(domain.hostname, '#EDEDEF'),
                  domainMatch(domain, data.reach),
                  certificateState(domain, data.now),
                  domain.status === 'public'
                    ? state('public', GREEN)
                    : domain.status === 'none'
                      ? state('no record', AMBER)
                      : domain.status === 'private'
                        ? state('private address', RED)
                        : state('lookup failed', AMBER),
                  mono(domain.addresses.join(', ') || '—', '#8B8B93'),
                ]),
              },
              note(
                'Point each domain at a public address of a server running this application. Administrators set these addresses on the Servers page. Certificates are issued automatically once it answers on ports 80 and 443, and renewed about 30 days before they expire. The certificate shown is the one that expires first among the servers.',
              ),
            ]
          : [
              note(
                config.auto_domain
                  ? 'No address yet: it gets one with its next deployment, if its server has a public address.'
                  : 'No address: only the other applications of its environment reach it. Turn on the automatic address, or add a domain.',
              ),
            ],
      };
    case 'env': {
      const env = Object.entries(config.env ?? {});
      const known = new Map(data.secrets.map((secret) => [secret.name, secret]));
      const rows: (readonly CellInput[])[] = [
        ...env.map(([name, value]): readonly CellInput[] => [
          mono(name),
          mono(value ?? '', '#8B8B93'),
          'run',
          { t: YML, dim: true },
        ]),
        ...(config.secrets ?? []).map((name): readonly CellInput[] => {
          const secret = known.get(name);
          return [
            mono(name),
            mono('••••••••', '#7E7E87'),
            secret ? state('secret', AMBER) : state('not set', RED),
            { t: secret ? secret.updatedAt.slice(0, 10) : '—', dim: true },
          ];
        }),
      ];
      return {
        title: 'Variables and secrets',
        desc: 'Secrets are write-only: encrypted, never read back by the interface, sent only to the agent that uses them.',
        blocks: rows.length
          ? [
              {
                type: 'table',
                cols: 'minmax(0,1.3fr) minmax(0,1fr) minmax(0,1fr) minmax(0,0.8fr)',
                heads: ['Name', 'Value', 'Scope', 'Modified'],
                rows,
              },
              note('Secret values are set in the environment, under Variables and secrets.'),
            ]
          : [note('No variable yet. Declare them under env: and secrets: in shipkeep.yml.')],
      };
    }
    case 'storage':
      return {
        title: 'Persistent storage',
        desc: 'Volumes mounted into containers. An app with a volume stays attached to its server.',
        // The page draws it: each volume has its backups.
        blocks: [],
      };
    case 'placement':
      return {
        title: 'Placement',
        ours: 1,
        desc: 'Where replicas run. Shipkeep spreads them across servers when it can.',
        blocks: [
          {
            type: 'fields',
            items: [
              field('Replicas', String(config.scale?.replicas ?? 1)),
              field('Spread', config.scale?.placement?.spread ?? 'node'),
              field('Servers', config.scale?.placement?.nodes?.join(', ')),
            ],
          },
          {
            type: 'table',
            title: 'Instances',
            aside: 'as reported by the agents',
            cols: 'minmax(0,1.3fr) minmax(0,0.7fr) minmax(0,1.1fr)',
            heads: ['Container', 'Server', 'State'],
            rows: data.replicas.length
              ? data.replicas.map((replica) => [
                  mono(replica.container || `#${String(replica.replica)}`),
                  mono(replica.nodeName),
                  observed(replica),
                ])
              : [[{ t: 'No instance running yet.', dim: true }, '', '']],
          },
        ],
      };
    case 'health': {
      const check = config.run?.healthcheck;
      const routed = !!config.auto_domain || !!config.domains?.length;
      return {
        title: 'Health check',
        desc: 'A new replica only receives traffic after it answers here.',
        blocks: [
          {
            type: 'fields',
            items: [
              field('Path', check?.path ? `GET ${check.path}` : undefined),
              field('Interval', check?.interval ?? 'default'),
              field('Timeout', check?.timeout ?? 'default'),
              field('Start period', check?.start_period ?? 'default', {
                h: 'Failures during it do not count',
              }),
              field('Healthy after', check?.healthy_threshold?.toString() ?? 'default'),
              field('Unhealthy after', check?.unhealthy_threshold?.toString() ?? 'default'),
            ],
          },
          // Without a check of its own, a routed application gets one of its port (ADR 0039).
          ...(check || !routed
            ? []
            : [
                note(
                  'No check is declared: a new replica receives traffic once its exposed port answers, and the deployment fails if nothing does.',
                ),
              ]),
        ],
      };
    }
    case 'limits':
      return {
        title: 'Resource limits',
        desc: 'Per replica. Placement takes it into account when choosing a server.',
        blocks: [
          {
            type: 'fields',
            items: [
              field('CPU', config.resources?.cpu ?? DEFAULT_LIMIT_TEXT.cpu),
              field('Memory', config.resources?.memory ?? DEFAULT_LIMIT_TEXT.memory),
              // Measured by the agent, which stops a container above it (ADR 0022).
              field('Disk', config.resources?.disk ?? DEFAULT_LIMIT_TEXT.disk),
              field('Read-only root', config.run?.read_only_root ? 'on' : 'off'),
              field('Replicas', String(config.scale?.replicas ?? 1)),
            ],
          },
        ],
      };
    default:
      return null;
  }
}
