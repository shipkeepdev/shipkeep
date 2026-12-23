import { NotFoundError, RateLimitedError } from '@shipkeep/domain';
import { describe, expect, it } from 'vitest';

import type { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext } from '../../identity/application/resource-security-context';
import type { TenantAccess } from '../../organizations/application/tenant-access';

import type { RepositoryLook, RepositorySource } from './ports';
import { RepositoryProposalQueries } from './repository-proposals';
import { RepositoryReadings } from './repository-readings';

const ORG = 'org';
const repository = { installationId: 7, repositoryId: 70 };
const context = { userId: 'user' } as ResourceSecurityContext;

function subject(files: Record<string, string>, refused?: string) {
  const read: string[] = [];
  const asked: unknown[] = [];
  const look: RepositoryLook = {
    fullName: 'acme-corp/shop',
    branch: 'main',
    commitSha: 'd'.repeat(40),
    files: Object.keys(files),
    whole: true,
    text: (path) => {
      read.push(path);
      return Promise.resolve(files[path]);
    },
  };
  const source = {
    look: (organizationId: string, location: object, reader: (one: RepositoryLook) => unknown) => {
      asked.push([organizationId, location]);
      return reader(look);
    },
  } as unknown as RepositorySource;
  const accounts = {
    run: (_context: unknown, work: () => unknown) => work(),
  } as unknown as AccountMutationAuthority;
  const access = {
    require: (_user: string, permission: string, target: object) => {
      asked.push([permission, target]);
      return permission === refused
        ? Promise.reject(new NotFoundError('organization'))
        : Promise.resolve();
    },
  } as unknown as TenantAccess;
  return {
    queries: new RepositoryProposalQueries(source, accounts, access, new RepositoryReadings()),
    read,
    asked,
  };
}

describe('the proposal of a repository (ADR 0039)', () => {
  it('reads the files of the only application, and proposes its shipkeep.yml', async () => {
    const { queries, read } = subject({
      Dockerfile: 'FROM node:22\nEXPOSE 4000\n',
      '.env.example': 'API_KEY=secret-value\n',
      'README.md': 'x',
    });
    const answer = await queries.propose(context, { organizationId: ORG }, repository);
    expect(read).toEqual(['Dockerfile', '.env.example']);
    expect(answer).toMatchObject({
      repository: 'acme-corp/shop',
      whole: true,
      leftOut: 0,
      candidates: [{ directory: '' }],
      proposal: {
        name: 'shop',
        ports: [4000],
        config: { name: 'shop', run: { port: 4000 }, secrets: ['API_KEY'] },
      },
    });
    expect(JSON.stringify(answer)).not.toContain('secret-value');
  });

  it('proposes nothing where there is a choice, a shipkeep.yml, or no application', async () => {
    const repositories: Record<string, string>[] = [
      { 'api/Dockerfile': 'EXPOSE 1', 'web/Dockerfile': 'EXPOSE 2' },
      { 'shipkeep.yml': 'version: 1', Dockerfile: 'EXPOSE 1' },
      { 'README.md': '' },
    ];
    for (const files of repositories) {
      const { queries, read } = subject(files);
      const answer = await queries.propose(context, { organizationId: ORG }, repository);
      expect([answer.proposal, read]).toEqual([null, []]);
    }
  });

  it('reads the directory and the Dockerfile that were chosen, and refuses one that is not there', async () => {
    const files = {
      'api/Dockerfile.dev': 'FROM node:22\nEXPOSE 1000',
      'api/Dockerfile.live': 'FROM node:22\nEXPOSE 2000',
      'web/package.json': '{}',
    };
    const chosen = { ...repository, directory: 'api', dockerfile: 'Dockerfile.live' };
    const { queries, read } = subject(files);
    const { proposal } = await queries.propose(context, { organizationId: ORG }, chosen);
    expect(proposal).toMatchObject({ name: 'api', ports: [2000], dockerfiles: [] });
    expect(read).toEqual(['api/Dockerfile.live']);
    for (const [request, code] of [
      [{ ...repository, directory: '../api' }, 'repository_directory_unknown'],
      [{ ...repository, directory: 'docs' }, 'repository_directory_unknown'],
      [{ ...chosen, dockerfile: '../../etc/passwd' }, 'repository_dockerfile_unknown'],
      [{ ...repository, dockerfile: 'Dockerfile.live' }, 'repository_dockerfile_unknown'],
    ] as const)
      await expect(
        queries.propose(context, { organizationId: ORG }, request),
      ).rejects.toMatchObject({ code });
    expect(read).toHaveLength(1);
  });

  it('needs what deploying it will need, and asks GitHub nothing without it', async () => {
    const environment = { organizationId: ORG, projectId: 'p', environmentId: 'e' };
    const project = { organizationId: ORG, projectId: 'p' };
    const allowed = subject({});
    await allowed.queries.propose(context, environment, repository);
    expect(allowed.asked).toEqual([
      ['deploy.run', environment],
      [ORG, repository],
    ]);
    for (const [target, permission] of [
      [{ organizationId: ORG }, 'project.create'],
      [project, 'environment.create'],
      [environment, 'deploy.run'],
    ] as const) {
      const { queries, asked } = subject({}, permission);
      await expect(queries.propose(context, target, repository)).rejects.toBeInstanceOf(
        NotFoundError,
      );
      expect(asked).toEqual([[permission, target]]);
    }
  });

  it('reads ten repositories a minute for each organization', async () => {
    const { queries } = subject({});
    const at = Date.parse('2026-12-23T10:00:30Z');
    const propose = (organizationId: string, now: number) =>
      queries.propose(context, { organizationId }, repository, now);
    for (let i = 0; i < 10; i++) await propose(ORG, at);
    await expect(propose(ORG, at)).rejects.toBeInstanceOf(RateLimitedError);
    await expect(propose('another', at)).resolves.toBeDefined();
    await expect(propose(ORG, at + 30_000)).resolves.toBeDefined();
  });
});
