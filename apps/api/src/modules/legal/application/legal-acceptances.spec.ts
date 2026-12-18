import type { DomainEvent, LegalSettings } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';

import { LegalAcceptances } from './legal-acceptances';
import type { LegalAcceptanceRecord, LegalStore } from './legal-store';

const terms = {
  document: 'terms',
  url: 'https://legal.example.com/terms/2',
  version: '2',
} as const;
const dpa = { document: 'dpa', url: 'https://legal.example.com/dpa/1', version: '1' } as const;
const privacy = {
  document: 'privacy',
  url: 'https://legal.example.com/privacy/3',
  version: '3',
} as const;

class MemoryLegalStore implements LegalStore {
  readonly rows: LegalAcceptanceRecord[] = [];
  readonly tenants: string[] = [];
  tenant<T>(organizationId: string, operation: () => Promise<T>): Promise<T> {
    this.tenants.push(organizationId);
    return operation();
  }
  accountAccepted(userId: string, version: string): Promise<boolean> {
    return Promise.resolve(
      this.rows.some(
        (row) => row.document === 'terms' && row.userId === userId && row.version === version,
      ),
    );
  }
  organizationAccepted(organizationId: string, version: string): Promise<boolean> {
    return Promise.resolve(
      this.rows.some(
        (row) =>
          row.document === 'dpa' &&
          row.organizationId === organizationId &&
          row.version === version,
      ),
    );
  }
  append(record: LegalAcceptanceRecord): Promise<boolean> {
    const duplicate = this.rows.some(
      (row) =>
        row.document === record.document &&
        row.version === record.version &&
        (record.document === 'terms'
          ? row.userId === record.userId
          : row.organizationId === record.organizationId),
    );
    if (!duplicate) this.rows.push(record);
    return Promise.resolve(!duplicate);
  }
}

function fixture(initial: LegalSettings = {}) {
  let settings = initial;
  const store = new MemoryLegalStore();
  const bus = new DomainEventBus();
  const events: DomainEvent[] = [];
  bus.subscribe((event) => {
    events.push(event);
    return Promise.resolve();
  });
  const legal = new LegalAcceptances({ current: () => settings }, store, bus);
  return {
    legal,
    store,
    events,
    set: (next: LegalSettings) => {
      settings = next;
    },
  };
}

const user = uuidv7();
const organization = uuidv7();
const actor = { kind: 'user', id: user, ip: '192.0.2.1' } as const;
const now = new Date('2026-12-18T20:00:00Z');

describe('legal acceptances (ADR 0037, section 9)', () => {
  it('asks nothing and records nothing when no document is set', async () => {
    const { legal, store } = fixture();
    expect(legal.documents()).toEqual({});
    expect(await legal.pending(user)).toEqual([]);
    await expect(legal.requireAccount(user)).resolves.toBeUndefined();
    await expect(legal.requireOrganization(organization)).resolves.toBeUndefined();
    expect(legal.terms(undefined)).toBeUndefined();
    expect(legal.terms('forged')).toBeUndefined();
    expect(legal.dpa('1')).toBeUndefined();
    // No query at all: a self-hosted installation pays nothing.
    expect(store.tenants).toEqual([]);
  });

  it('asks an account for the current terms until it accepts them, once per version', async () => {
    const { legal, store, events, set } = fixture({ terms, privacy });
    expect(await legal.pending(user)).toEqual([terms]);
    await expect(legal.requireAccount(user)).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'legal_acceptance_required',
      details: { documents: [terms] },
    });
    const accepted = legal.terms('2');
    if (!accepted) throw new Error('terms are set');
    expect(await legal.recordTerms(user, accepted, actor, now)).toBe(true);
    // Replayed: nothing more is recorded or audited.
    expect(await legal.recordTerms(user, accepted, actor, now)).toBe(false);
    expect(store.rows).toEqual([
      {
        id: expect.any(String),
        userId: user,
        organizationId: null,
        document: 'terms',
        version: '2',
        acceptedAt: now,
      },
    ]);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'identity.legal_accepted',
        actor,
        target: { type: 'user', id: user },
        payload: { document: 'terms', version: '2', url: terms.url },
        occurredAt: now,
      }),
    ]);
    expect(events[0]?.organizationId).toBeUndefined();
    expect(await legal.pending(user)).toEqual([]);
    // Another account is not covered by this one's acceptance.
    expect(await legal.pending(uuidv7())).toEqual([terms]);
    // A new version asks again.
    const next = { ...terms, version: '3', url: 'https://legal.example.com/terms/3' };
    set({ terms: next, privacy });
    expect(await legal.pending(user)).toEqual([next]);
  });

  it('refuses any version but the current one before anything is written', () => {
    const { legal } = fixture({ terms, dpa });
    for (const offered of [undefined, '1', '3', '2 ', '../2'])
      expect(() => legal.terms(offered)).toThrow(
        expect.objectContaining({ code: 'legal_version_changed' }),
      );
    expect(() => legal.dpa('2')).toThrow(
      expect.objectContaining({
        code: 'legal_version_changed',
        details: { document: 'dpa', version: '1', url: dpa.url },
      }),
    );
  });

  it('never records a document under the other one', async () => {
    const { legal, store } = fixture({ terms, dpa });
    await expect(legal.recordTerms(user, dpa, actor, now)).rejects.toThrow();
    await expect(legal.recordDpa(organization, user, terms, actor, now)).rejects.toThrow();
    expect(store.rows).toEqual([]);
  });

  it("holds an organization's new work until an owner accepts the current DPA", async () => {
    const { legal, store, events } = fixture({ dpa });
    await expect(legal.requireOrganization(organization)).rejects.toMatchObject({
      kind: 'conflict',
      code: 'dpa_acceptance_required',
      details: dpa,
    });
    expect(store.tenants).toEqual([organization]);
    const accepted = legal.dpa('1');
    if (!accepted) throw new Error('the DPA is set');
    expect(await legal.recordDpa(organization, user, accepted, actor, now)).toBe(true);
    // A second owner, or the same one again: the organization already accepted this version.
    expect(await legal.recordDpa(organization, uuidv7(), accepted, actor, now)).toBe(false);
    await expect(legal.requireOrganization(organization)).resolves.toBeUndefined();
    expect(await legal.organizationAccepted(uuidv7())).toBe(false);
    expect(store.rows).toEqual([
      expect.objectContaining({ userId: user, organizationId: organization, document: 'dpa' }),
    ]);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'organization.dpa_accepted',
        organizationId: organization,
        actor,
        target: { type: 'organization', id: organization },
        payload: { document: 'dpa', version: '1', url: dpa.url },
      }),
    ]);
  });
});
