import { generateKeyPairSync, sign, verify } from 'node:crypto';

import {
  type DomainEvent,
  LegalAcceptanceRequiredError,
  NotFoundError,
  organizationSuspendedError,
  Secret,
} from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { ConfirmationKeyProvider } from '../../fleet/application/ports';
import type { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { LegalAcceptances } from '../../legal/application/legal-acceptances';
import type { TenantAccess } from '../../organizations/application/tenant-access';
import type { OrganizationSuspensions } from '../../organizations/application/organization-suspensions';
import type { ConfirmationRequest } from '../domain/confirmation-token';

import { ConfirmationCommands } from './confirmation-commands';
import { ConfirmationTargets } from './confirmation-targets';
import { ConfirmationVerifier } from './confirmation-verifier';
import type { ConfirmationRecord, ConfirmationStore } from './ports';

const org = '019d0000-0000-7000-8000-00000000000a';
const node = '019d0000-0000-7000-8000-00000000000b';
const user = '019d0000-0000-7000-8000-00000000000c';
const other = '019d0000-0000-7000-8000-00000000000d';
const application = '019d0000-0000-7000-8000-00000000000e';
const project = '019d0000-0000-7000-8000-00000000000f';
const environment = '019d0000-0000-7000-8000-000000000010';
const now = new Date('2026-11-05T12:00:00Z');
const context = { userId: user, securityVersion: 0, ip: '203.0.113.9', userAgent: 'spec' };
const request: ConfirmationRequest = { organizationId: org, action: 'node.remove', target: node };

class MemoryStore implements ConfirmationStore {
  readonly records = new Map<string, ConfirmationRecord>();
  insert(record: ConfirmationRecord): Promise<void> {
    this.records.set(record.id, record);
    return Promise.resolve();
  }
  consume(id: string, wanted: ConfirmationRequest, userId: string, at: Date): Promise<boolean> {
    const record = this.records.get(id);
    const action: string | undefined = record?.action;
    if (
      !record ||
      record.usedAt ||
      record.expiresAt <= at ||
      record.userId !== userId ||
      record.organizationId !== wanted.organizationId ||
      action !== wanted.action ||
      record.target !== wanted.target
    )
      return Promise.resolve(false);
    this.records.set(id, { ...record, usedAt: at });
    return Promise.resolve(true);
  }
  usable(id: string, wanted: ConfirmationRequest, userId: string, at: Date): Promise<boolean> {
    const record = this.records.get(id);
    const action: string | undefined = record?.action;
    return Promise.resolve(
      !!record &&
        !record.usedAt &&
        record.expiresAt > at &&
        record.userId === userId &&
        record.organizationId === wanted.organizationId &&
        action === wanted.action &&
        record.target === wanted.target,
    );
  }
}

function setup(
  options: {
    allowed?: boolean;
    name?: string | null;
    /** An account resolver that names any account it is asked for. */
    anyAccount?: boolean;
    /** Where the application's resolver says it lives; null when it does not say. */
    located?: { projectId: string; environmentId: string } | null;
    /** The organization is suspended (ADR 0037). */
    suspended?: boolean;
    /** The requester has new terms to accept (ADR 0037, section 9). */
    termsPending?: boolean;
  } = {},
) {
  const pair = generateKeyPairSync('ed25519');
  const keys: ConfirmationKeyProvider = {
    publicKeyPem: () =>
      Promise.resolve(pair.publicKey.export({ type: 'spki', format: 'pem' }).toString()),
    signConfirmation: (input) => Promise.resolve(sign(null, input, pair.privateKey)),
    verifyConfirmation: (input, signature) =>
      Promise.resolve(verify(null, input, pair.publicKey, signature)),
  };
  const store = new MemoryStore();
  const bus = new DomainEventBus();
  const events: DomainEvent[] = [];
  bus.subscribe((event) => {
    events.push(event);
    return Promise.resolve();
  });
  const targets = new ConfirmationTargets();
  targets.register('organization.delete', {
    resolve: (wanted) => Promise.resolve(wanted.target === org ? { name: 'acme' } : null),
  });
  targets.register('node.remove', {
    resolve: (wanted) =>
      Promise.resolve(
        wanted.target === node && options.name !== null ? { name: options.name ?? 'edge-1' } : null,
      ),
  });
  targets.register('application.delete', {
    resolve: (wanted) =>
      Promise.resolve(
        wanted.target === application
          ? {
              name: 'billing-api',
              ...(options.located === null
                ? {}
                : {
                    environment: options.located ?? {
                      projectId: project,
                      environmentId: environment,
                    },
                  }),
            }
          : null,
      ),
  });
  /** Every permission check and API token check, with the scope it was made on. */
  const asked: unknown[] = [];
  const accounts = {
    run: <T>(_context: unknown, operation: () => Promise<T>, authority: unknown) => {
      asked.push(['token', authority]);
      return operation();
    },
  } as unknown as AccountMutationAuthority;
  const access = {
    require: (_user: string, permission: string, scope: unknown) => {
      asked.push(['member', { permission, target: scope }]);
      return options.allowed === false
        ? Promise.reject(new NotFoundError('resource'))
        : Promise.resolve();
    },
  } as unknown as TenantAccess;
  targets.register('account.delete', {
    resolve: (wanted) =>
      Promise.resolve(
        options.anyAccount || (wanted.target === user && wanted.organizationId === user)
          ? { name: 'owner@example.com' }
          : null,
      ),
  });
  const scopes: string[] = [];
  const inline = {
    runTenant: <T>(org: string, work: () => Promise<T>) => {
      scopes.push(`tenant:${org}`);
      return work();
    },
    runAccountDiscovery: <T>(account: string, work: () => Promise<T>) => {
      scopes.push(`account:${account}`);
      return work();
    },
  };
  const suspensions = {
    assertNotSuspended: () =>
      options.suspended ? Promise.reject(organizationSuspendedError('terms')) : Promise.resolve(),
  } as unknown as OrganizationSuspensions;
  const termsAsked: string[] = [];
  const legal = {
    requireAccount: (userId: string) => {
      termsAsked.push(userId);
      return options.termsPending
        ? Promise.reject(
            new LegalAcceptanceRequiredError([
              { document: 'terms', url: 'https://legal.example.com/terms/2', version: '2' },
            ]),
          )
        : Promise.resolve();
    },
  } as unknown as LegalAcceptances;
  const commands = new ConfirmationCommands(
    store,
    inline,
    keys,
    targets,
    accounts,
    access,
    bus,
    suspensions,
    legal,
  );
  const verifier = new ConfirmationVerifier(store, keys);
  return { commands, verifier, store, events, asked, scopes, termsAsked };
}
const typed = (typedName: string) => ({ ...request, typedName });

describe('confirmation tokens end to end', () => {
  it('issues a signed token once the exact name is typed, and accepts it exactly once', async () => {
    const { commands, verifier, store, events } = setup();
    const issued = await commands.issue(context, typed('edge-1'), now);
    expect(issued.expiresAt).toEqual(new Date(now.getTime() + 300_000));
    expect(store.records.get(issued.id)).toMatchObject({ userId: user, usedAt: null });
    expect(events.map((event) => [event.type, event.organizationId, event.target.id])).toEqual([
      ['confirmation.issued', org, issued.id],
    ]);
    expect(JSON.stringify(events)).not.toContain(issued.token.expose());

    await expect(verifier.consume(issued.token, request, user, now)).resolves.toBe(issued.id);
    await expect(verifier.consume(issued.token, request, user, now)).rejects.toMatchObject({
      code: 'confirmation_rejected',
    });
  });

  it("issues a suspended organization's deletion only, and no other action (ADR 0037)", async () => {
    const { commands, store, scopes } = setup({ suspended: true });
    await expect(commands.issue(context, typed('edge-1'), now)).rejects.toMatchObject({
      code: 'organization_suspended',
    });
    // Refused before its target is even read, and nothing is stored.
    expect(scopes).toEqual([]);
    expect(store.records.size).toBe(0);
  });

  it("issues an organization's deletion only while its owner has new terms to accept (ADR 0037)", async () => {
    const { commands, store, scopes, termsAsked } = setup({ termsPending: true });
    await expect(commands.issue(context, typed('edge-1'), now)).rejects.toMatchObject({
      code: 'legal_acceptance_required',
    });
    // Refused before its target is even read, for the account that asked, and nothing is stored.
    expect(termsAsked).toEqual([user]);
    expect(scopes).toEqual([]);
    expect(store.records.size).toBe(0);
    // Its deletion is how a sole owner leaves before it deletes its account: never held.
    const deletion = { action: 'organization.delete', target: org, typedName: 'acme' };
    const issued = await commands.issue(context, { organizationId: org, ...deletion }, now);
    expect(store.records.get(issued.id)).toMatchObject({ action: 'organization.delete' });
    expect(termsAsked).toEqual([user]);
  });

  it('refuses wrong names, unknown targets, actions and missing permission', async () => {
    for (const name of ['edge-2', 'EDGE-1', ' edge-1', ''])
      await expect(setup().commands.issue(context, typed(name), now)).rejects.toMatchObject({
        code: 'confirmation_name_mismatch',
      });
    await expect(
      setup({ name: null }).commands.issue(context, typed('edge-1'), now),
    ).rejects.toMatchObject({ kind: 'not_found' });
    await expect(
      setup().commands.issue(context, { ...typed('edge-1'), action: 'project.delete' }, now),
    ).rejects.toMatchObject({ code: 'unknown_confirmation_action' });
    await expect(
      setup({ allowed: false }).commands.issue(context, typed('edge-1'), now),
    ).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('rejects forged, foreign, expired and mismatched tokens without spending them', async () => {
    const { commands, verifier, store } = setup();
    const issued = await commands.issue(context, typed('edge-1'), now);
    const [header = '', payload = '', signature = ''] = issued.token.expose().split('.');
    const flipped = `${signature.slice(0, -2)}${signature.endsWith('AA') ? 'BA' : 'AA'}`;
    const foreign = await setup().commands.issue(context, typed('edge-1'), now);
    for (const [token, wanted, requester, at] of [
      [new Secret(`${header}.${payload}.${flipped}`), request, user, now],
      [foreign.token, request, user, now],
      [issued.token, { ...request, target: other }, user, now],
      [issued.token, { ...request, organizationId: other }, user, now],
      [issued.token, request, other, now],
      [issued.token, request, user, new Date(now.getTime() + 300_000)],
      [new Secret('not a token'), request, user, now],
    ] as const)
      await expect(verifier.consume(token, wanted, requester, at)).rejects.toMatchObject({
        code: 'confirmation_rejected',
      });
    expect(store.records.get(issued.id)?.usedAt).toBeNull();
    await expect(verifier.consume(issued.token, request, user, now)).resolves.toBe(issued.id);
  });

  describe('an action checked on an environment (application.delete)', () => {
    const wanted = {
      organizationId: org,
      action: 'application.delete',
      target: application,
      typedName: 'billing-api',
    };
    const scope = { organizationId: org, projectId: project, environmentId: environment };

    it('asks for the permission where the application lives, for members and API tokens', async () => {
      const { commands, verifier, asked } = setup();
      const issued = await commands.issue(context, wanted, now);
      const authority = { permission: 'environment.update', target: scope };
      expect(asked).toEqual([
        ['token', authority],
        ['member', authority],
      ]);
      await expect(
        verifier.consume(
          issued.token,
          { organizationId: org, action: 'application.delete', target: application },
          user,
          now,
        ),
      ).resolves.toBe(issued.id);
      // The token names its action: it cannot remove a server with the same id.
      const other = await commands.issue(context, wanted, now);
      await expect(
        verifier.consume(
          other.token,
          { organizationId: org, action: 'node.remove', target: application },
          user,
          now,
        ),
      ).rejects.toMatchObject({ code: 'confirmation_rejected' });
    });

    it('answers a missing resource for an unknown, unplaced or forbidden application', async () => {
      const unknown = setup();
      await expect(
        unknown.commands.issue(context, { ...wanted, target: other }, now),
      ).rejects.toMatchObject({ kind: 'not_found' });
      // No permission is asked on a scope that could not be read.
      expect(unknown.asked).toEqual([]);
      // A resolver that does not say where the resource lives fails closed.
      const unplaced = setup({ located: null });
      await expect(unplaced.commands.issue(context, wanted, now)).rejects.toMatchObject({
        kind: 'not_found',
      });
      expect(unplaced.asked).toEqual([]);
      await expect(
        setup({ allowed: false }).commands.issue(context, wanted, now),
      ).rejects.toMatchObject({ kind: 'not_found' });
      await expect(
        setup().commands.issue(context, { ...wanted, typedName: 'billing' }, now),
      ).rejects.toMatchObject({ code: 'confirmation_name_mismatch' });
    });

    it('keeps an organization action on the organization alone', async () => {
      const { commands, asked } = setup();
      await commands.issue(context, typed('edge-1'), now);
      const authority = { permission: 'node.manage', target: { organizationId: org } };
      expect(asked).toEqual([
        ['token', authority],
        ['member', authority],
      ]);
    });
  });
});

describe('confirmations of actions on the account itself (account.delete)', () => {
  const wanted = { action: 'account.delete', target: user, typedName: 'owner@example.com' };
  const accountRequest: ConfirmationRequest = {
    organizationId: user,
    action: 'account.delete',
    target: user,
  };

  it('issues one for the address typed, in the account scope, outside any organization', async () => {
    const { commands, verifier, store, events, asked, scopes } = setup();
    const issued = await commands.issueForAccount(context, wanted, now);
    expect(scopes).toEqual([`account:${user}`]);
    // No tenant permission is asked: the account acts on itself.
    expect(asked).toEqual([['token', undefined]]);
    expect(store.records.get(issued.id)).toMatchObject({
      organizationId: user,
      action: 'account.delete',
      target: user,
      userId: user,
    });
    expect(events.map((event) => [event.type, event.organizationId, event.actor.kind])).toEqual([
      ['confirmation.issued', undefined, 'user'],
    ]);
    // Its claims name the account in place of an organization.
    const payload = JSON.parse(
      Buffer.from(issued.token.expose().split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(payload).toMatchObject({ org: user, sub: user, action: 'account.delete', target: user });
    await expect(verifier.consume(issued.token, accountRequest, user, now)).resolves.toBe(
      issued.id,
    );
  });

  it('refuses another account, an API token, a wrong address and tenant actions', async () => {
    // Even where a resolver would name any account, the command confirms the requester's own.
    for (const options of [{}, { anyAccount: true }])
      await expect(
        setup(options).commands.issueForAccount(context, { ...wanted, target: other }, now),
      ).rejects.toMatchObject({ kind: 'not_found' });
    const token = { ...context, apiCredential: { id: other, value: new Secret('x'.repeat(43)) } };
    await expect(setup().commands.issueForAccount(token, wanted, now)).rejects.toMatchObject({
      kind: 'not_found',
    });
    for (const typedName of ['OWNER@example.com', 'owner@example.com ', 'other@example.com', ''])
      await expect(
        setup().commands.issueForAccount(context, { ...wanted, typedName }, now),
      ).rejects.toMatchObject({ code: 'confirmation_name_mismatch' });
    await expect(
      setup().commands.issueForAccount(context, { ...wanted, action: 'node.remove' }, now),
    ).rejects.toMatchObject({ code: 'unknown_confirmation_action' });
  });

  it('never issues an account action on an organization route', async () => {
    await expect(
      setup().commands.issue(
        context,
        { organizationId: org, action: 'account.delete', target: user, typedName: 'x' },
        now,
      ),
    ).rejects.toMatchObject({ code: 'unknown_confirmation_action' });
  });

  it('keeps an account token off every organization request, and the reverse', async () => {
    const { commands, verifier } = setup();
    const account = await commands.issueForAccount(context, wanted, now);
    await expect(
      verifier.consume(account.token, { ...accountRequest, organizationId: org }, user, now),
    ).rejects.toMatchObject({ code: 'confirmation_rejected' });
    const tenant = await commands.issue(context, typed('edge-1'), now);
    await expect(
      verifier.consume(tenant.token, { ...accountRequest, target: node }, user, now),
    ).rejects.toMatchObject({ code: 'confirmation_rejected' });
  });
});
