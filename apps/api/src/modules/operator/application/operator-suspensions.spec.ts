import {
  type AccountStatus,
  type DomainEvent,
  NotFoundError,
  type OrganizationSuspension,
  type SuspensionReason,
} from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { OperatorNotice, OperatorNotices } from '../../identity/application/identity-ports';

import { OperatorSuspensions } from './operator-suspensions';
import type { OperatorAccount, OperatorOrganization, OperatorStore } from './ports';

const NOW = new Date('2026-12-18T20:00:00Z');
const OWNER = '0190f5a8-7b1c-7e2d-8f3a-000000000001';
const OTHER = '0190f5a8-7b1c-7e2d-8f3a-000000000002';
const ALONE = '0190f5a8-7b1c-7e2d-8f3a-0000000000a1';
const SHARED = '0190f5a8-7b1c-7e2d-8f3a-0000000000a2';
const ELSEWHERE = '0190f5a8-7b1c-7e2d-8f3a-0000000000a3';

interface Account {
  id: string;
  email: string;
  status: AccountStatus;
  verified: boolean;
  reason: SuspensionReason | null;
  at: Date | null;
}
interface Organization {
  id: string;
  slug: string;
  owners: string[];
  reason: SuspensionReason | null;
  at: Date | null;
  withAccount: string | null;
}

/** The store in memory, with a transaction that rolls everything back when its work throws. */
class MemoryOperatorStore implements OperatorStore {
  accounts = new Map<string, Account>();
  organizations = new Map<string, Organization>();
  scope: string | undefined;

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    const accounts = structuredClone(this.accounts);
    const organizations = structuredClone(this.organizations);
    try {
      return await work();
    } catch (error: unknown) {
      this.accounts = accounts;
      this.organizations = organizations;
      throw error;
    }
  }
  lockAccount(email: string): Promise<OperatorAccount | undefined> {
    const found = [...this.accounts.values()].find((account) => account.email === email);
    return Promise.resolve(found && { ...found });
  }
  setAccountStatus(
    id: string,
    change: { status: AccountStatus; reason: SuspensionReason | null; at: Date | null },
  ): Promise<void> {
    const account = this.accounts.get(id);
    if (!account) throw new Error('unknown account');
    Object.assign(account, change);
    return Promise.resolve();
  }
  organizationsOwnedAlone(accountId: string): Promise<string[]> {
    return Promise.resolve(
      [...this.organizations.values()]
        .filter((org) => org.owners.length === 1 && org.owners[0] === accountId)
        .map((org) => org.id),
    );
  }
  organizationsSuspendedWith(accountId: string): Promise<string[]> {
    return Promise.resolve(
      [...this.organizations.values()]
        .filter((org) => org.withAccount === accountId)
        .map((org) => org.id),
    );
  }
  async inOrganization<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    this.scope = organizationId;
    try {
      return await work();
    } finally {
      this.scope = undefined;
    }
  }
  private scoped(organizationId: string): Organization | undefined {
    if (this.scope !== organizationId) throw new Error('outside the organization scope');
    return this.organizations.get(organizationId);
  }
  lockOrganization(organizationId: string): Promise<OperatorOrganization | undefined> {
    const org = this.scoped(organizationId);
    if (!org) return Promise.resolve(undefined);
    const account = org.withAccount ? this.accounts.get(org.withAccount) : undefined;
    const suspension: OrganizationSuspension = {
      reason: org.reason,
      withAccount: account?.reason ? { id: account.id, reason: account.reason } : null,
    };
    return Promise.resolve({ id: org.id, slug: org.slug, owners: [...org.owners], suspension });
  }
  setOwnSuspension(
    organizationId: string,
    reason: SuspensionReason | null,
    at: Date | null,
  ): Promise<void> {
    Object.assign(this.scoped(organizationId) ?? {}, { reason, at });
    return Promise.resolve();
  }
  setSuspendedWith(organizationId: string, accountId: string | null): Promise<void> {
    Object.assign(this.scoped(organizationId) ?? {}, { withAccount: accountId });
    return Promise.resolve();
  }
  ownerEmails(organizationId: string): Promise<string[]> {
    const org = this.scoped(organizationId);
    return Promise.resolve(
      (org?.owners ?? []).flatMap((id) => {
        const email = this.accounts.get(id)?.email;
        return email ? [email] : [];
      }),
    );
  }
}

function fixture(options: { mail?: boolean } = {}) {
  const store = new MemoryOperatorStore();
  const account = (id: string, email: string, status: AccountStatus = 'active') =>
    store.accounts.set(id, { id, email, status, verified: true, reason: null, at: null });
  account(OWNER, 'owner@example.com');
  account(OTHER, 'other@example.com');
  const organization = (id: string, slug: string, owners: string[]) =>
    store.organizations.set(id, { id, slug, owners, reason: null, at: null, withAccount: null });
  organization(ALONE, 'alone', [OWNER]);
  organization(SHARED, 'shared', [OWNER, OTHER]);
  organization(ELSEWHERE, 'elsewhere', [OTHER]);
  const bus = new DomainEventBus();
  const published: DomainEvent[] = [];
  bus.subscribe((event) => {
    published.push(event);
    return Promise.resolve();
  });
  const sent: { email: string; notice: OperatorNotice }[] = [];
  const notices: OperatorNotices = {
    enabled: options.mail ?? true,
    notify: (email, notice) => {
      sent.push({ email, notice });
      return Promise.resolve();
    },
  };
  return {
    store,
    bus,
    published,
    sent,
    service: new OperatorSuspensions(store, notices, bus),
    audited: () => published.map((event) => [event.type, event.actor.kind, event.target.id]),
  };
}

describe('the operator suspends an account (ADR 0037, section 7)', () => {
  it('suspends it with the organizations it alone owns, and no other', async () => {
    const { store, service, published, audited, sent } = fixture();
    const result = await service.suspendAccount(' Owner@Example.com ', 'abuse', NOW);

    expect(result).toEqual({
      email: 'owner@example.com',
      organizations: [{ id: ALONE, slug: 'alone' }],
    });
    expect(store.accounts.get(OWNER)).toMatchObject({
      status: 'suspended',
      reason: 'abuse',
      at: NOW,
    });
    expect(store.organizations.get(ALONE)).toMatchObject({ withAccount: OWNER, reason: null });
    expect(store.organizations.get(SHARED)).toMatchObject({ withAccount: null, reason: null });
    expect(store.organizations.get(ELSEWHERE)).toMatchObject({ withAccount: null });
    // Each organization's event in its log, the account's as an account event, by the operator.
    expect(audited()).toEqual([
      ['organization.suspended', 'operator', ALONE],
      ['identity.suspended', 'operator', OWNER],
    ]);
    expect(published[0]).toMatchObject({
      organizationId: ALONE,
      payload: { reason: 'abuse', account: OWNER },
      occurredAt: NOW,
    });
    expect(published[1]?.organizationId).toBeUndefined();
    expect(published[1]?.payload).toEqual({ reason: 'abuse', organizations: [ALONE] });
    expect(sent).toEqual([
      {
        email: 'owner@example.com',
        notice: { kind: 'account_suspended', reason: 'abuse', organizations: ['alone'] },
      },
    ]);
  });

  it('leaves an organization that gained another owner since it was listed', async () => {
    const { store, service, audited } = fixture();
    // Listed as the account's alone, then another owner arrives before its lock is taken.
    const listed = store.organizationsOwnedAlone.bind(store);
    store.organizationsOwnedAlone = async (accountId) => {
      const ids = await listed(accountId);
      store.organizations.get(ALONE)?.owners.push(OTHER);
      return ids;
    };
    const result = await service.suspendAccount('owner@example.com', 'abuse', NOW);
    expect(result.organizations).toEqual([]);
    expect(store.organizations.get(ALONE)).toMatchObject({ withAccount: null });
    expect(audited()).toEqual([['identity.suspended', 'operator', OWNER]]);
  });

  it('suspends a pending account, which comes back pending', async () => {
    const { store, service } = fixture();
    Object.assign(store.accounts.get(OWNER) ?? {}, { status: 'pending', verified: false });
    await service.suspendAccount('owner@example.com', 'terms', NOW);
    expect(store.accounts.get(OWNER)?.status).toBe('suspended');
    await service.unsuspendAccount('owner@example.com', NOW);
    expect(store.accounts.get(OWNER)).toMatchObject({ status: 'pending', reason: null, at: null });
  });

  it('unsuspends it with the organizations suspended with it, unless suspended on their own', async () => {
    const { store, service, audited, published, sent } = fixture();
    await service.suspendAccount('owner@example.com', 'abuse', NOW);
    const second = '0190f5a8-7b1c-7e2d-8f3a-0000000000a4';
    store.organizations.set(second, {
      id: second,
      slug: 'second',
      owners: [OWNER],
      reason: 'legal',
      at: NOW,
      withAccount: OWNER,
    });
    published.length = 0;
    sent.length = 0;

    const result = await service.unsuspendAccount('owner@example.com', NOW);

    expect(result).toEqual({
      email: 'owner@example.com',
      organizations: [
        { id: ALONE, slug: 'alone', suspended: false },
        { id: second, slug: 'second', suspended: true },
      ],
    });
    expect(store.accounts.get(OWNER)).toMatchObject({ status: 'active', reason: null, at: null });
    expect(store.organizations.get(ALONE)).toMatchObject({ withAccount: null, reason: null });
    // Suspended on its own as well: that suspension holds.
    expect(store.organizations.get(second)).toMatchObject({ withAccount: null, reason: 'legal' });
    expect(audited()).toEqual([
      ['organization.unsuspended', 'operator', ALONE],
      ['organization.unsuspended', 'operator', second],
      ['identity.unsuspended', 'operator', OWNER],
    ]);
    expect(published.map((event) => event.payload)).toEqual([
      { account: OWNER, suspended: false },
      { account: OWNER, suspended: true },
      { organizations: [ALONE, second] },
    ]);
    expect(sent).toEqual([{ email: 'owner@example.com', notice: { kind: 'account_unsuspended' } }]);
  });

  it('refuses an unknown account, one already suspended, or not suspended, and changes nothing', async () => {
    const { store, service, published } = fixture();
    const before = structuredClone(store.accounts);
    await expect(service.suspendAccount('nobody@example.com', 'abuse', NOW)).rejects.toThrow(
      NotFoundError,
    );
    await expect(service.unsuspendAccount('nobody@example.com', NOW)).rejects.toThrow(
      NotFoundError,
    );
    await expect(service.unsuspendAccount('owner@example.com', NOW)).rejects.toMatchObject({
      code: 'account_not_suspended',
    });
    await service.suspendAccount('other@example.com', 'abuse', NOW);
    const after = structuredClone(store.accounts);
    await expect(service.suspendAccount('other@example.com', 'terms', NOW)).rejects.toMatchObject({
      code: 'account_already_suspended',
    });
    expect(store.accounts).toEqual(after);
    expect(store.accounts.get(OWNER)).toEqual(before.get(OWNER));
    expect(published.map((event) => event.target.id)).not.toContain(OWNER);
  });

  it('changes nothing when the audit fails', async () => {
    const { store, service, bus } = fixture();
    bus.subscribe((event) =>
      event.type === 'identity.suspended'
        ? Promise.reject(new Error('audit store down'))
        : Promise.resolve(),
    );
    const accounts = structuredClone(store.accounts);
    const organizations = structuredClone(store.organizations);
    await expect(service.suspendAccount('owner@example.com', 'abuse', NOW)).rejects.toThrow(
      'audit store down',
    );
    expect(store.accounts).toEqual(accounts);
    expect(store.organizations).toEqual(organizations);
  });

  it('splits the notice of an account that alone owns many organizations into bounded mails', async () => {
    const { store, service, sent } = fixture();
    const slugs = Array.from(
      { length: 120 },
      (_, index) => `org-${String(index).padStart(3, '0')}`,
    );
    for (const [index, slug] of slugs.entries()) {
      const id = `0190f5a8-7b1c-7e2d-8f3a-${String(index).padStart(12, '0')}`;
      store.organizations.set(id, {
        id,
        slug,
        owners: [OWNER],
        reason: null,
        at: null,
        withAccount: null,
      });
    }
    await service.suspendAccount('owner@example.com', 'abuse', NOW);
    const listed = sent.flatMap(({ notice }) =>
      notice.kind === 'account_suspended' ? [notice.organizations] : [],
    );
    expect(sent.every(({ email }) => email === 'owner@example.com')).toBe(true);
    expect(listed.length).toBe(3);
    expect(listed.every((chunk) => chunk.length <= 50)).toBe(true);
    expect(listed.flat().sort()).toEqual([...slugs, 'alone'].sort());
  });

  it('refuses an account being deleted, and changes nothing', async () => {
    const { store, service, published } = fixture();
    Object.assign(store.accounts.get(OWNER) ?? {}, { status: 'deleting' });
    const before = structuredClone(store.organizations);
    await expect(service.suspendAccount('owner@example.com', 'abuse', NOW)).rejects.toMatchObject({
      code: 'account_deleting',
    });
    expect(store.accounts.get(OWNER)?.status).toBe('deleting');
    expect(store.organizations).toEqual(before);
    expect(published).toEqual([]);
  });

  it('sends nothing without email', async () => {
    const { service, sent } = fixture({ mail: false });
    await service.suspendAccount('owner@example.com', 'abuse', NOW);
    await service.unsuspendAccount('owner@example.com', NOW);
    expect(sent).toEqual([]);
  });
});

describe('the operator suspends an organization (ADR 0037, section 7)', () => {
  it('suspends it on its own and tells its owners why', async () => {
    const { store, service, audited, published, sent } = fixture();
    expect(await service.suspendOrganization(SHARED, 'security', NOW)).toEqual({
      id: SHARED,
      slug: 'shared',
    });
    expect(store.organizations.get(SHARED)).toMatchObject({ reason: 'security', at: NOW });
    expect(audited()).toEqual([['organization.suspended', 'operator', SHARED]]);
    expect(published[0]).toMatchObject({
      organizationId: SHARED,
      payload: { reason: 'security', account: null },
    });
    expect(sent.map((mail) => mail.email)).toEqual(['owner@example.com', 'other@example.com']);
    expect(sent[0]?.notice).toEqual({
      kind: 'organization_suspended',
      reason: 'security',
      organization: 'shared',
    });
  });

  it('unsuspends it, and tells its owners', async () => {
    const { store, service, audited, sent } = fixture();
    await service.suspendOrganization(ELSEWHERE, 'request', NOW);
    sent.length = 0;
    expect(await service.unsuspendOrganization(ELSEWHERE, NOW)).toEqual({
      id: ELSEWHERE,
      slug: 'elsewhere',
      suspended: false,
    });
    expect(store.organizations.get(ELSEWHERE)).toMatchObject({ reason: null, at: null });
    expect(audited().at(-1)).toEqual(['organization.unsuspended', 'operator', ELSEWHERE]);
    expect(sent).toEqual([
      {
        email: 'other@example.com',
        notice: { kind: 'organization_unsuspended', organization: 'elsewhere' },
      },
    ]);
  });

  it("keeps the suspension that came with its owner's account", async () => {
    const { store, service, published, sent } = fixture();
    await service.suspendAccount('owner@example.com', 'abuse', NOW);
    await service.suspendOrganization(ALONE, 'legal', NOW);
    published.length = 0;
    sent.length = 0;
    expect(await service.unsuspendOrganization(ALONE, NOW)).toMatchObject({ suspended: true });
    expect(store.organizations.get(ALONE)).toMatchObject({ reason: null, withAccount: OWNER });
    expect(published.map((event) => event.payload)).toEqual([{ account: null, suspended: true }]);
    // Still suspended: no notice says otherwise.
    expect(sent).toEqual([]);
    await expect(service.unsuspendOrganization(ALONE, NOW)).rejects.toMatchObject({
      code: 'organization_suspended_with_account',
    });
  });

  it('refuses an unknown organization, or a second suspension, and changes nothing', async () => {
    const { store, service } = fixture();
    const missing = '0190f5a8-7b1c-7e2d-8f3a-0000000000ff';
    await expect(service.suspendOrganization(missing, 'abuse', NOW)).rejects.toThrow(NotFoundError);
    await expect(service.unsuspendOrganization(missing, NOW)).rejects.toThrow(NotFoundError);
    await expect(service.unsuspendOrganization(SHARED, NOW)).rejects.toMatchObject({
      code: 'organization_not_suspended',
    });
    await service.suspendOrganization(SHARED, 'abuse', NOW);
    const after = structuredClone(store.organizations);
    await expect(service.suspendOrganization(SHARED, 'terms', NOW)).rejects.toMatchObject({
      code: 'organization_already_suspended',
    });
    expect(store.organizations).toEqual(after);
  });

  it('changes nothing when the audit fails', async () => {
    const { store, service, bus } = fixture();
    bus.subscribe(() => Promise.reject(new Error('audit store down')));
    const organizations = structuredClone(store.organizations);
    await expect(service.suspendOrganization(SHARED, 'abuse', NOW)).rejects.toThrow(
      'audit store down',
    );
    expect(store.organizations).toEqual(organizations);
  });
});
