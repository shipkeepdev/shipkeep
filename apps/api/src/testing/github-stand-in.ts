import { createHash, createHmac, generateKeyPairSync, randomUUID, verify } from 'node:crypto';

/** A repository of the stand-in: what Shipkeep reads of one. */
export interface StandInRepository {
  readonly id: number;
  fullName: string;
  readonly defaultBranch?: string;
  readonly private?: boolean;
  /** The commit each branch points to. */
  branches: Record<string, string>;
  /** The files of every commit, by path. */
  files: Record<string, string>;
}

interface StandInApp {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly owner: string;
  readonly manifest: Manifest;
  readonly publicKey: string;
  readonly privateKey: string;
  readonly webhookSecret: string;
  /** What each installation accepted, as the App asked when it was made. */
  permissions: Record<string, string>;
}

interface StandInInstallation {
  readonly id: number;
  readonly appId: number;
  readonly account: { readonly login: string; readonly type: 'User' | 'Organization' };
  /** The repositories chosen, or every one. */
  repositories: 'all' | number[];
  readonly createdAt: Date;
  updatedAt: Date;
  suspendedAt: Date | null;
}

interface Manifest {
  readonly name: string;
  readonly redirect_url: string;
  readonly setup_url?: string;
  readonly setup_on_update?: boolean;
  readonly hook_attributes: { readonly url: string };
  readonly default_permissions: Record<string, string>;
}

/** A commit status GitHub received. */
export interface ReceivedStatus {
  readonly repositoryId: number;
  readonly sha: string;
  readonly state: string;
  readonly context: string;
  readonly description: string | null;
  readonly targetUrl: string | null;
}

/** A webhook delivery as GitHub sends it, signed with the App's secret. */
export interface StandInDelivery {
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** GitHub keeps times to the second. */
const seconds = (date: Date) => new Date(Math.floor(date.getTime() / 1000) * 1000);
const iso = (date: Date) => seconds(date).toISOString().replace('.000Z', 'Z');

/**
 * A stand-in for GitHub that answers as GitHub's public documentation says (#844), at the HTTP
 * level, so that Shipkeep's own clients run against it:
 *
 * - github.com registers an App from a manifest and sends the owner to `redirect_url` with `code`
 *   and `state`. An installation sends them to `setup_url`, with `installation_id` and
 *   `setup_action=install`, never with a `code`; so does each change of its repositories, with
 *   `setup_action=update`, when the manifest has `setup_on_update`. A member who may only ask an
 *   owner comes back with `setup_action=request` alone.
 * - api.github.com checks the App's JWT, answers 404 for another App's installation, refuses a token
 *   for a repository the installation does not include (422) or a suspended installation (403), and
 *   mints stateless tokens, `ghs_APPID_JWT`, about 520 characters long.
 *
 * Events are returned, not delivered: a test delivers them when it wants, late or never.
 */
export class GithubStandIn {
  readonly repositories = new Map<number, StandInRepository>();
  readonly statuses: ReceivedStatus[] = [];
  /** Every request received: the method and the path. */
  readonly requests: string[] = [];
  /** Answers instead of GitHub while set: an outage, a refusal. Undefined lets GitHub answer. */
  intercept:
    | ((method: string, path: string) => Response | undefined | Promise<Response | undefined>)
    | null = null;
  private readonly apps = new Map<number, StandInApp>();
  private readonly installations = new Map<number, StandInInstallation>();
  private readonly codes = new Map<string, number>();
  private readonly tokens = new Map<
    string,
    {
      installationId: number;
      repositories: 'all' | number[];
      permissions: Record<string, string>;
    }
  >();
  private nextApp = 929_292;
  private nextInstallation = 77_001;
  private clock = 0;

  /** github.com creates the App the manifest describes; where it then sends the owner. */
  register(manifestJson: string, state: string, owner = 'acme-corp'): string {
    const manifest = JSON.parse(manifestJson) as Manifest;
    const id = this.nextApp++;
    const keys = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    this.apps.set(id, {
      id,
      slug: manifest.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      name: manifest.name,
      owner,
      manifest,
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      webhookSecret: `whsec_test_fake_${String(id)}`,
      permissions: { ...manifest.default_permissions },
    });
    const code = createHash('sha1')
      .update(`code-${String(id)}`)
      .digest('hex');
    this.codes.set(code, id);
    return withQuery(manifest.redirect_url, { code, state });
  }

  /** The App registered last, or the one of that identifier. */
  app(id = this.nextApp - 1): StandInApp {
    const app = this.apps.get(id);
    if (!app) throw new Error('No such App on the stand-in.');
    return app;
  }

  /** An owner installs the App: GitHub's event, and where it sends them. */
  install(
    appId: number,
    repositories: 'all' | number[],
    account: StandInInstallation['account'] = { login: 'acme-corp', type: 'Organization' },
  ): { id: number; location: string; event: StandInDelivery } {
    const app = this.app(appId);
    const now = this.now();
    const installation: StandInInstallation = {
      id: this.nextInstallation++,
      appId,
      account,
      repositories,
      createdAt: now,
      updatedAt: now,
      suspendedAt: null,
    };
    this.installations.set(installation.id, installation);
    return {
      id: installation.id,
      location: this.setup(app, { installation_id: installation.id, setup_action: 'install' }),
      event: this.event(app, 'installation', 'created', installation),
    };
  }

  /** An owner changes the repositories of an installation. */
  choose(id: number, repositories: 'all' | number[]): { location: string; event: StandInDelivery } {
    const installation = this.installation(id);
    const app = this.app(installation.appId);
    installation.repositories = repositories;
    installation.updatedAt = this.now();
    return {
      location: app.manifest.setup_on_update
        ? this.setup(app, { installation_id: id, setup_action: 'update' })
        : '',
      event: this.event(app, 'installation_repositories', 'added', installation),
    };
  }

  /** A member of a GitHub organization asks its owners to install the App: nothing is installed. */
  request(appId: number): string {
    return this.setup(this.app(appId), { setup_action: 'request' });
  }

  suspend(id: number): StandInDelivery {
    const installation = this.installation(id);
    installation.updatedAt = installation.suspendedAt = this.now();
    return this.event(this.app(installation.appId), 'installation', 'suspend', installation);
  }

  /** The App goes, and its installations with it. */
  deleteApp(appId: number): void {
    this.apps.delete(appId);
    for (const [id, installation] of this.installations)
      if (installation.appId === appId) this.installations.delete(id);
  }

  /** A push to a branch of a repository, as the App's webhook reports it. */
  push(
    installationId: number,
    repositoryId: number,
    branch: string,
    commit: string,
  ): StandInDelivery {
    const installation = this.installation(installationId);
    this.repository(repositoryId).branches[branch] = commit;
    return this.sign(this.app(installation.appId), 'push', {
      ref: `refs/heads/${branch}`,
      after: commit,
      deleted: false,
      repository: { id: repositoryId },
      installation: { id: installationId },
      sender: { login: 'octocat' },
    });
  }

  /** A body signed as GitHub signs a delivery of this App. */
  sign(app: StandInApp, event: string, payload: object): StandInDelivery {
    const body = JSON.stringify(payload);
    return {
      body,
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': randomUUID(),
        'x-hub-signature-256': `sha256=${createHmac('sha256', app.webhookSecret).update(body).digest('hex')}`,
      },
    };
  }

  /** api.github.com, as the `fetch` of Shipkeep's clients. */
  readonly fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const { origin, pathname, searchParams } = new URL(url);
    if (origin !== 'https://api.github.com') throw new Error(`unexpected host: ${origin}`);
    const method = init.method ?? 'GET';
    this.requests.push(`${method} ${pathname}`);
    const intercepted = await this.intercept?.(method, pathname);
    if (intercepted) return intercepted;
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const headers = new Headers(init.headers);
    const answer = this.answer(
      method,
      pathname.split('/').slice(1).map(decodeURIComponent),
      searchParams,
      (headers.get('authorization') ?? '').replace(/^Bearer /, ''),
      (body ?? {}) as Record<string, unknown>,
    );
    // A file's content is JSON unless its raw bytes are asked for.
    return headers.get('accept') === 'application/vnd.github.raw' && answer.status === 200
      ? new Response(Buffer.from(((await answer.json()) as { content: string }).content, 'base64'))
      : answer;
  };

  private answer(
    method: string,
    path: readonly string[],
    query: URLSearchParams,
    credential: string,
    body: Record<string, unknown>,
  ): Response {
    const [first = '', second = '', third = ''] = path;
    if (method === 'POST' && first === 'app-manifests') return this.convert(second);
    if (first === 'app' && second === 'installations') {
      const app = this.signedIn(credential);
      if (app instanceof Response) return app;
      const installation = this.installations.get(Number(third));
      // Another App's installation is as unknown as none.
      if (installation?.appId !== app.id) return refusal(404, 'Not Found');
      if (method === 'GET') return json(200, this.describe(app, installation));
      if (method === 'POST' && path.at(3) === 'access_tokens')
        return this.mint(app, installation, body);
    }
    const token = this.tokens.get(credential);
    if (!token) return refusal(401, 'Bad credentials');
    if (method === 'DELETE' && first === 'installation') {
      this.tokens.delete(credential);
      return new Response(null, { status: 204 });
    }
    const reached = [...this.repositories.values()].filter(
      ({ id }) => token.repositories === 'all' || token.repositories.includes(id),
    );
    if (first === 'installation' && second === 'repositories') {
      const size = Number(query.get('per_page') ?? 30);
      const from = (Number(query.get('page') ?? 1) - 1) * size;
      return json(200, {
        total_count: reached.length,
        repository_selection: token.repositories === 'all' ? 'all' : 'selected',
        repositories: reached.slice(from, from + size).map(describeRepository),
      });
    }
    const repository =
      first === 'repositories'
        ? reached.find(({ id }) => id === Number(second))
        : reached.find(({ fullName }) => fullName === `${second}/${third}`);
    if (!repository) return refusal(404, 'Not Found');
    if (first === 'repositories') return json(200, describeRepository(repository));
    return this.ofRepository(method, repository, path.slice(3), query, token.permissions, body);
  }

  private ofRepository(
    method: string,
    repository: StandInRepository,
    path: readonly string[],
    query: URLSearchParams,
    permissions: Record<string, string>,
    body: Record<string, unknown>,
  ): Response {
    const [what = '', name = ''] = path;
    if (method === 'GET' && what === 'branches') {
      const sha = repository.branches[name];
      return sha ? json(200, { name, commit: { sha } }) : refusal(404, 'Branch not found');
    }
    if (method === 'GET' && what === 'contents') {
      const known = Object.values(repository.branches).includes(query.get('ref') ?? '');
      const text = known ? repository.files[path.slice(1).join('/')] : undefined;
      if (text === undefined) return refusal(404, 'Not Found');
      const bytes = Buffer.from(text, 'utf8');
      return json(200, {
        type: 'file',
        encoding: 'base64',
        size: bytes.length,
        path: path.slice(1).join('/'),
        sha: createHash('sha1')
          .update(`blob ${String(bytes.length)}\0`)
          .update(bytes)
          .digest('hex'),
        content: bytes.toString('base64'),
      });
    }
    if (method === 'POST' && what === 'statuses') {
      if (permissions['statuses'] !== 'write')
        return refusal(403, 'Resource not accessible by integration');
      // GitHub answers 422 for a commit it does not have.
      if (!/^[0-9a-f]{40}$/.test(name))
        return refusal(422, `No commit found for SHA: ${name}`.slice(0, 80));
      this.statuses.push({
        repositoryId: repository.id,
        sha: name,
        state: String(body['state']),
        context: typeof body['context'] === 'string' ? body['context'] : 'default',
        description: typeof body['description'] === 'string' ? body['description'] : null,
        targetUrl: typeof body['target_url'] === 'string' ? body['target_url'] : null,
      });
      return json(201, { id: this.statuses.length, state: body['state'] });
    }
    throw new Error(`The stand-in has no ${method} ${path.join('/')}.`);
  }

  private convert(code: string): Response {
    const id = this.codes.get(code);
    // Single use.
    this.codes.delete(code);
    if (id === undefined) return refusal(404, 'Not Found');
    const app = this.app(id);
    return json(201, {
      id,
      slug: app.slug,
      node_id: 'A_fake',
      owner: { login: app.owner, id: 1, type: 'Organization' },
      name: app.name,
      description: null,
      external_url: 'https://shipkeep.example.com',
      html_url: `https://github.com/apps/${app.slug}`,
      created_at: iso(new Date()),
      updated_at: iso(new Date()),
      permissions: app.permissions,
      events: ['push'],
      client_id: 'Iv23liFakeStandIn',
      client_secret: 'sk_test_fake_client_secret',
      webhook_secret: app.webhookSecret,
      pem: app.privateKey,
    });
  }

  /** The App a JWT is signed by, or GitHub's refusal. */
  private signedIn(jwt: string): StandInApp | Response {
    const [header = '', claims = '', signature = ''] = jwt.split('.');
    const read = (part: string) => {
      try {
        return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<
          string,
          unknown
        >;
      } catch {
        return {};
      }
    };
    const { iss, iat, exp } = read(claims);
    const now = Date.now() / 1000;
    const app = this.apps.get(Number(iss));
    if (!app) return refusal(404, 'Integration not found');
    if (
      read(header)['alg'] !== 'RS256' ||
      !verify(
        'RSA-SHA256',
        Buffer.from(`${header}.${claims}`),
        app.publicKey,
        Buffer.from(signature, 'base64url'),
      ) ||
      typeof iat !== 'number' ||
      typeof exp !== 'number' ||
      iat > now ||
      exp < now ||
      exp - now > 600
    )
      return refusal(401, 'A JSON web token could not be decoded');
    return app;
  }

  private mint(
    app: StandInApp,
    installation: StandInInstallation,
    body: Record<string, unknown>,
  ): Response {
    if (installation.suspendedAt) return refusal(403, 'This installation has been suspended');
    const asked = body['repository_ids'] as number[] | undefined;
    const { repositories } = installation;
    const reaches = (id: number) =>
      this.repositories.has(id) && (repositories === 'all' || repositories.includes(id));
    if (asked && !asked.every(reaches))
      return refusal(
        422,
        'There is at least one repository that does not exist or is not accessible to the parent installation.',
      );
    const permissions = (body['permissions'] ?? app.permissions) as Record<string, string>;
    for (const [name, level] of Object.entries(permissions))
      if (!app.permissions[name] || (level === 'write' && app.permissions[name] !== 'write'))
        return refusal(422, 'The permissions requested are not granted to this installation.');
    const part = (length: number) =>
      (randomUUID().replace(/-/g, '') + 'fake-Jwt_part').repeat(12).slice(0, length);
    const token = `ghs_${String(app.id)}_${part(36)}.${part(384)}.${part(86)}`;
    this.tokens.set(token, {
      installationId: installation.id,
      repositories: asked ?? repositories,
      permissions,
    });
    return json(201, {
      token,
      expires_at: iso(new Date(Date.now() + 3_600_000)),
      permissions,
      repository_selection: asked ? 'selected' : repositories === 'all' ? 'all' : 'selected',
    });
  }

  private describe(app: StandInApp, installation: StandInInstallation) {
    return {
      id: installation.id,
      account: { ...installation.account, id: 6_811_672 },
      repository_selection: installation.repositories === 'all' ? 'all' : 'selected',
      app_id: app.id,
      app_slug: app.slug,
      target_id: 6_811_672,
      target_type: installation.account.type,
      permissions: app.permissions,
      events: ['push'],
      created_at: iso(installation.createdAt),
      updated_at: iso(installation.updatedAt),
      suspended_at: installation.suspendedAt ? iso(installation.suspendedAt) : null,
      suspended_by: null,
    };
  }

  private event(
    app: StandInApp,
    event: string,
    action: string,
    installation: StandInInstallation,
  ): StandInDelivery {
    return this.sign(app, event, {
      action,
      installation: this.describe(app, installation),
      sender: { login: 'octocat' },
    });
  }

  private setup(app: StandInApp, query: Record<string, string | number>): string {
    return app.manifest.setup_url ? withQuery(app.manifest.setup_url, query) : '';
  }

  private installation(id: number): StandInInstallation {
    const installation = this.installations.get(id);
    if (!installation) throw new Error('No such installation on the stand-in.');
    return installation;
  }

  private repository(id: number): StandInRepository {
    const repository = this.repositories.get(id);
    if (!repository) throw new Error('No such repository on the stand-in.');
    return repository;
  }

  /** Each change comes at least a second after the one before, as a person's do. */
  private now(): Date {
    this.clock = Math.max(seconds(new Date()).getTime(), this.clock + 1000);
    return new Date(this.clock);
  }
}

function describeRepository(repository: StandInRepository) {
  return {
    id: repository.id,
    name: repository.fullName.split('/')[1],
    full_name: repository.fullName,
    private: repository.private ?? true,
    default_branch: repository.defaultBranch ?? 'main',
  };
}

function withQuery(url: string, query: Record<string, string | number>): string {
  const target = new URL(url);
  for (const [name, value] of Object.entries(query)) target.searchParams.set(name, String(value));
  return target.href;
}

function json(status: number, body: object): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function refusal(status: number, message: string): Response {
  return json(status, { message, documentation_url: 'https://docs.github.com/rest' });
}
