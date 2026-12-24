import {
  candidateFacts,
  CODE_LETTERS,
  closedToServers,
  freshPairingCode,
  generatePairingReference,
  installs,
  isPairingReference,
  MAX_WRONG_CODES,
  type PairingCandidate,
  readPairingCode,
  resolveCode,
  type ServerPairing,
} from './server-pairing';

const now = new Date('2026-12-24T18:00:00Z');
const pairing: ServerPairing = {
  id: 'pairing',
  organizationId: 'org',
  referenceHash: 'a'.repeat(64),
  state: 'open',
  wrongCodes: 0,
  createdAt: now,
  expiresAt: new Date(now.getTime() + 3_600_000),
};
const facts = {
  hostname: 'ubuntu-noble-latest-amd64-base',
  system: 'Ubuntu 24.04.4 LTS',
  architecture: 'x86_64',
  processors: 8,
  memoryBytes: 33_345_323_008,
  diskFreeBytes: 214_000_000_000,
  diskTotalBytes: 240_000_000_000,
};
const candidate = (code: string, state: PairingCandidate['state'] = 'waiting') =>
  ({ id: code, code, state }) as PairingCandidate;

describe('server pairing', () => {
  it('draws a reference of 128 bits that a command line can hold', () => {
    const drawn = new Set(Array.from({ length: 50 }, () => generatePairingReference()));
    expect(drawn.size).toBe(50);
    for (const reference of drawn) {
      expect(reference).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(isPairingReference(reference)).toBe(true);
    }
    for (const wrong of [
      '',
      'a'.repeat(21),
      'a'.repeat(43),
      `${'a'.repeat(21)}'`,
      `${'a'.repeat(22)}\n`,
    ])
      expect(isPairingReference(wrong)).toBe(false);
  });

  it('draws six consonants, never the code of another server of the pairing', () => {
    // No vowel, so no word; none of the letters read as a digit either.
    expect(CODE_LETTERS).toMatch(/^[B-Z]{20}$/);
    expect(CODE_LETTERS).not.toMatch(/[AEIOUY]/);
    for (let i = 0; i < 50; i++) expect(freshPairingCode([])).toMatch(/^[B-Z]{3}-[B-Z]{3}$/);
    const letters = Array.from('BBBBBBCCCCCC', (letter) => CODE_LETTERS.indexOf(letter));
    expect(freshPairingCode(['BBB-BBB'], () => letters.shift() ?? 0)).toBe('CCC-CCC');
  });

  it('reads a code as a person types it, and nothing else', () => {
    for (const typed of ['KTR-HXB', 'ktrhxb', ' ktr hxb ', 'KTR – HXB', 'k t r - h x b'])
      expect(readPairingCode(typed)).toBe('KTR-HXB');
    for (const typed of [
      '',
      'KTR-HX',
      'KTR-HXBB',
      'KTA-HXB',
      'KTR-HX1',
      'КТР-НХВ',
      'K'.repeat(400),
    ])
      expect(readPairingCode(typed)).toBeUndefined();
  });

  it('takes servers while it is open, for its hour, up to three', () => {
    expect(closedToServers(pairing, 0, now)).toBeUndefined();
    expect(closedToServers(pairing, 3, now)).toBe('full');
    expect(closedToServers(pairing, 0, pairing.expiresAt)).toBe('unavailable');
    expect(closedToServers({ ...pairing, state: 'confirmed' }, 0, now)).toBe('unavailable');
    expect(closedToServers({ ...pairing, state: 'ended' }, 0, now)).toBe('unavailable');
    expect(closedToServers(undefined, 0, now)).toBe('unavailable');
  });

  it('finds the server the code designates, and counts the wrong codes', () => {
    const servers = [candidate('KTR-HXB'), candidate('BCD-FGH')];
    expect(resolveCode(pairing, servers, 'BCD-FGH', now)).toEqual({
      kind: 'found',
      candidate: servers[1],
    });
    expect(resolveCode(pairing, servers, 'ZZZ-ZZZ', now)).toEqual({ kind: 'wrong', left: 4 });
    // Not a code at all: a typing mistake costs nothing.
    expect(resolveCode(pairing, servers, 'KTR', now)).toEqual({ kind: 'unreadable' });
    const last = { ...pairing, wrongCodes: MAX_WRONG_CODES - 1 };
    expect(resolveCode(last, servers, 'ZZZ-ZZZ', now)).toEqual({ kind: 'wrong', left: 0 });
    // The right code still counts on the last attempt.
    expect(resolveCode(last, servers, 'KTR-HXB', now)).toMatchObject({ kind: 'found' });
    expect(resolveCode(pairing, [candidate('KTR-HXB', 'refused')], 'KTR-HXB', now)).toEqual({
      kind: 'wrong',
      left: 4,
    });
    for (const closed of [
      { ...pairing, state: 'ended' as const },
      { ...pairing, state: 'confirmed' as const },
      { ...pairing, expiresAt: now },
    ])
      expect(resolveCode(closed, servers, 'KTR-HXB', now)).toEqual({ kind: 'closed' });
  });

  it('lets only the accepted server install, within its hour, until it joined', () => {
    const confirmed = { ...pairing, state: 'confirmed' as const };
    const accepted = { ...candidate('BCDFGH', 'confirmed'), nodeId: null };
    expect(installs(confirmed, accepted, now)).toBe(true);
    expect(installs(confirmed, accepted, new Date(confirmed.expiresAt.getTime() - 1))).toBe(true);
    expect(installs(confirmed, accepted, confirmed.expiresAt)).toBe(false);
    expect(installs(confirmed, { ...accepted, nodeId: 'node' }, now)).toBe(false);
    for (const state of ['open', 'ended'] as const)
      expect(installs({ ...pairing, state }, accepted, now)).toBe(false);
    for (const state of ['waiting', 'refused'] as const)
      expect(installs(confirmed, { ...accepted, state }, now)).toBe(false);
    expect(installs(undefined, accepted, now)).toBe(false);
    expect(installs(confirmed, undefined, now)).toBe(false);
  });

  it('keeps what a server says of itself bounded and printable', () => {
    expect(candidateFacts(facts)).toEqual(facts);
    for (const [key, value] of [
      ['hostname', ''],
      ['hostname', 'a'.repeat(254)],
      ['hostname', 'web-1\u001b[2J'],
      ['hostname', '<img src=x>'],
      ['hostname', "web'; rm -rf / #"],
      ['system', 'Ubuntu\n24.04'],
      ['system', 'U'.repeat(65)],
      ['system', 'Ubuntu \u202e24.04'],
      ['architecture', 'riscv64'],
      ['processors', 0],
      ['processors', 1.5],
      ['processors', 100_000],
      ['memoryBytes', -1],
      ['memoryBytes', Number.MAX_SAFE_INTEGER + 2],
      ['diskFreeBytes', Number.NaN],
      ['diskTotalBytes', '240'],
    ] as const)
      expect(() => candidateFacts({ ...facts, [key]: value }), key).toThrow(
        expect.objectContaining({ code: 'pairing_facts_invalid' }),
      );
    expect(() => candidateFacts({ ...facts, note: 'more' })).toThrow(
      expect.objectContaining({ code: 'pairing_facts_invalid' }),
    );
  });
});
