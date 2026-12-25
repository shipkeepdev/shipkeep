import { createHash, randomBytes } from 'node:crypto';

import { Secret, SYSTEM_ACTOR } from '@shipkeep/domain';

import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { OrderedServers } from './application/ordered-servers';
import { PairingRequests } from './application/pairing-requests';
import {
  FLEET_TRANSACTION,
  type FleetTransaction,
  SERVER_PAIRING_STORE,
  type ServerPairingStore,
} from './application/ports';

const facts = {
  hostname: 'web-1',
  system: 'Ubuntu 24.04.4 LTS',
  architecture: 'x86_64',
  processors: 4,
  memoryBytes: 8_000_000_000,
  diskFreeBytes: 74_000_000_000,
  diskTotalBytes: 80_000_000_000,
};
const given = { ipv4: '8.8.8.8', ipv6: '2a01:4f8:c17::/64' };

interface Opened {
  readonly id: string;
  readonly reference: Secret;
}

/** ADR 0044: a server that was ordered is known by the address its provider gave it. */
describe('a server that was ordered', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  const ordered = () => fixture.app.get(OrderedServers);
  const requests = () => fixture.app.get(PairingRequests);
  // The script itself has its own spec: here, a server is given the reference as it is.
  const open = async (name: string, now?: Date): Promise<Opened> => {
    const { pairingId, firstBoot } = await ordered().open(
      fixture.organizationId,
      name,
      (reference) => reference,
      SYSTEM_ACTOR,
      now,
    );
    return { id: pairingId, reference: new Secret(firstBoot) };
  };
  /** A server runs the command of a pairing, from an address. */
  const present = async ({ reference }: Opened, sourceAddress: string) => {
    const secret = randomBytes(32).toString('base64url');
    const secretHash = createHash('sha256').update(secret).digest('hex');
    const { code } = await requests().present({ reference, secretHash, facts, sourceAddress });
    return { code, secretHash };
  };
  const server = (pairingId: string, secretHash: string) =>
    fixture.app
      .get<FleetTransaction>(FLEET_TRANSACTION)
      .runTenant(fixture.organizationId, async () => {
        const servers = await fixture.app
          .get<ServerPairingStore>(SERVER_PAIRING_STORE)
          .candidates(fixture.organizationId, pairingId);
        const found = servers.find((one) => one.secretHash === secretHash);
        return (
          found && { state: found.state, name: found.name, publicAddress: found.publicAddress }
        );
      });
  const accepted = (name: string) => ({ state: 'confirmed', name, publicAddress: '8.8.8.8' });
  const waiting = { state: 'waiting', name: null, publicAddress: null };
  const typed = (pairing: Opened, code: string, name: string) =>
    fixture.post(`${fixture.root}/server-pairings/${pairing.id}/accept`, 'admin', {
      code,
      name,
      publicAddress: null,
      password: fixture.password.expose(),
    });

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
  });
  beforeEach(() => fixture.prisma.identityThrottle.deleteMany());
  afterAll(async () => {
    await fixture.close();
  });

  it.each([
    ['web-ipv4', '8.8.8.8'],
    ['web-ipv6', '2a01:4f8:c17::1'],
  ])('is accepted without a code from its own address (%s)', async (name, address) => {
    const pairing = await open(name);
    await ordered().created(fixture.organizationId, pairing.id, given);
    const { secretHash } = await present(pairing, address);
    expect(await server(pairing.id, secretHash)).toEqual(accepted(name));
    const events = await auditLog().findMany({
      where: { targetId: pairing.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.map(({ action, actorId }) => [action, actorId])).toEqual([
      ['fleet.server_pairing.opened', null],
      ['fleet.server_pairing.presented', null],
      ['fleet.server_pairing.confirmed', null],
    ]);
    expect(events[2]?.metadata).toMatchObject({ name, sourceAddress: address });
  });

  it('is accepted when it called before its provider said its address', async () => {
    const pairing = await open('web-early');
    const stranger = await present(pairing, '9.9.9.9');
    const early = await present(pairing, '8.8.8.8');
    expect(await server(pairing.id, early.secretHash)).toEqual(waiting);
    await ordered().created(fixture.organizationId, pairing.id, given);
    expect(await server(pairing.id, early.secretHash)).toEqual(accepted('web-early'));
    expect(await server(pairing.id, stranger.secretHash)).toMatchObject({ state: 'refused' });
  });

  it('waits for its code from another address, and takes it', async () => {
    const pairing = await open('web-proxy');
    await ordered().created(fixture.organizationId, pairing.id, given);
    const { secretHash, code } = await present(pairing, '9.9.9.9');
    expect(await server(pairing.id, secretHash)).toEqual(waiting);
    // Its own order does not hold its name against it.
    await typed(pairing, code, 'web-proxy').expect(200);
    expect(await server(pairing.id, secretHash)).toMatchObject({
      state: 'confirmed',
      name: 'web-proxy',
    });
  });

  it('keeps its name while it is on its way, and no longer', async () => {
    const pairing = await open('web-kept');
    await expect(open('web-kept')).rejects.toMatchObject({ code: 'node_name_taken' });
    const plain = await fixture.post(`${fixture.root}/server-pairings`, 'admin', {}).expect(201);
    const other = plain.body as { id: string; reference: string };
    const { code } = await present(
      { ...pairing, reference: new Secret(other.reference) },
      '9.9.9.9',
    );
    await typed({ ...pairing, id: other.id }, code, 'web-kept').expect(409);
    await ordered().notCreated(fixture.organizationId, pairing.id);
    await expect(present(pairing, '8.8.8.8')).rejects.toMatchObject({
      code: 'pairing_unavailable',
    });
    await open('web-kept');
    // An hour later, nobody waits for that one either.
    await open('web-kept', new Date(Date.now() + 61 * 60_000));
  });

  it('waits when its name was taken meanwhile, and says why to whoever types the code', async () => {
    const pairing = await open('web-late');
    await ordered().created(fixture.organizationId, pairing.id, given);
    await enrollTestNode(fixture, { name: 'web-late', facts: {} });
    const { secretHash, code } = await present(pairing, '8.8.8.8');
    expect(await server(pairing.id, secretHash)).toEqual(waiting);
    await typed(pairing, code, 'web-late').expect(409);
    await fixture.prisma.identityThrottle.deleteMany();
    await typed(pairing, code, 'web-later').expect(200);
  });

  it('refuses a name that no server can have', async () => {
    await expect(open('Web 1; reboot')).rejects.toMatchObject({ code: 'node_name_invalid' });
  });

  it('is not ordered by a panel that has nothing to install it with', async () => {
    // The panel of the tests has no HTTPS and no built installer.
    await expect(ordered().firstBoot()).rejects.toMatchObject({
      code: 'server_installer_unavailable',
    });
  });
});
