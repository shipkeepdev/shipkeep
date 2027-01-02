import { TestBed } from '@angular/core/testing';

import { Count, I18n } from './i18n';

// The language is kept in localStorage: put it back, or later files read French.
afterEach(() => {
  try {
    localStorage.removeItem('shipkeep-lang');
  } catch {
    // No storage: nothing was kept.
  }
});

describe('I18n.t', () => {
  it('keeps a French sign on the line of the word before it', () => {
    const i18n = TestBed.inject(I18n);
    i18n.use('fr');
    const full = i18n.t('{name}: disk {percent} % full', { name: 'edge-1', percent: 91 });
    expect(full).toBe('edge-1\u00a0: disque plein à 91\u00a0%');
    // Only the copy is French typography: what is put in it stays as it was typed.
    expect(i18n.t('{name}: disk {percent} % full', { name: 'a : b', percent: 1 })).toContain(
      'a : b',
    );
    i18n.use('en');
    expect(i18n.t('{name}: disk {percent} % full', { name: 'edge-1', percent: 91 })).toBe(
      'edge-1: disk 91 % full',
    );
  });
});

describe('I18n.count', () => {
  it('gives each count the form of its language, and a dash to an unknown one', () => {
    const i18n = TestBed.inject(I18n);
    i18n.use('en');
    expect(i18n.count(0, '{n} project', '{n} projects')).toBe('0 projects');
    expect(i18n.count(1, '{n} project', '{n} projects')).toBe('1 project');
    expect(i18n.count(2, '{n} project', '{n} projects')).toBe('2 projects');
    expect(i18n.count(null, '{n} member', '{n} members')).toBe('— members');
    i18n.use('fr');
    // French counts zero as singular.
    expect(i18n.count(0, '{n} project', '{n} projects')).toBe('0 projet');
    expect(i18n.count(1, '{n} server', '{n} servers')).toBe('1 serveur');
    expect(i18n.count(3, '{n} environment', '{n} environments')).toBe('3 environnements');
  });
});

describe('a list of names in a text', () => {
  it('ends as each language ends one', () => {
    const i18n = TestBed.inject(I18n);
    const text = (names: string[]) => i18n.t('on {names}', { names: { names } });
    i18n.use('en');
    expect([text(['a']), text(['a', 'b'])]).toEqual(['on a', 'on a and b']);
    i18n.use('fr');
    expect(text(['a', 'b', 'c'])).toBe('on a, b et c');
  });
});

describe('I18n.size', () => {
  it('writes an amount of bytes in the interface language, alone or in a text', () => {
    const i18n = TestBed.inject(I18n);
    const GIB = 2 ** 30;
    const sizes = [0, 320 * 2 ** 20, GIB, 4.2 * GIB, 9.96 * GIB, 18.4 * GIB];
    i18n.use('en');
    expect(sizes.map((bytes) => i18n.size(bytes))).toEqual([
      '0 MiB',
      '320 MiB',
      '1 GiB',
      '4.2 GiB',
      '10 GiB',
      '18 GiB',
    ]);
    i18n.use('fr');
    expect(sizes.map((bytes) => i18n.size(bytes))).toEqual([
      '0 Mio',
      '320 Mio',
      '1 Gio',
      '4,2 Gio',
      '10 Gio',
      '18 Gio',
    ]);
    const values = { used: { bytes: 4.2 * GIB }, size: { bytes: 10 * GIB } };
    expect(i18n.t('{used} of {size}', values)).toBe('4,2 Gio sur 10 Gio');
    // A name that reads like a size stays as typed, and an absent value shows its place.
    expect(i18n.t('{name} · {other}', { name: '4.2 GiB' })).toBe('4.2 GiB · {other}');
  });
});

describe('I18n.money', () => {
  it('writes an amount of hundredths in the interface language', () => {
    const i18n = TestBed.inject(I18n);
    i18n.use('en');
    expect(i18n.money(899, 'EUR')).toBe('€8.99');
    expect(i18n.money(120000, 'USD')).toBe('$1,200.00');
    i18n.use('fr');
    expect(i18n.money(899, 'EUR').replace(/\s/g, ' ')).toBe('8,99 €');
    i18n.use('en');
  });
});

describe('count pipe', () => {
  it('reads the language and keeps the other values', () => {
    const i18n = TestBed.inject(I18n);
    const count = TestBed.runInInjectionContext(() => new Count());
    i18n.use('en');
    expect(
      count.transform(1, '{running} of {n} replica running', '{running} of {n} replicas running', {
        running: 0,
      }),
    ).toBe('0 of 1 replica running');
    expect(count.transform(undefined, '{n} agent', '{n} agents')).toBe('— agents');
    i18n.use('fr');
    expect(count.transform(0, '{n} agent connected · mTLS', '{n} agents connected · mTLS')).toBe(
      '0 agent connecté · mTLS',
    );
  });

  it('formats dates in the interface language (#273)', () => {
    const i18n = TestBed.inject(I18n);
    // Local time: the same calendar day in every time zone the tests run in.
    const at = '2026-11-21T12:00:07';
    i18n.use('en');
    expect(i18n.date(at, 'mediumDate')).toMatch(/Nov 21, 2026/);
    // Medium keeps the seconds, as Angular's medium did.
    expect(i18n.date(at)).toMatch(/Nov 21, 2026.*12:00:07/);
    i18n.use('fr');
    expect(i18n.date(at, 'mediumDate')).toMatch(/21 nov\. 2026/);
    expect(i18n.date(at)).toMatch(/21 nov\. 2026.*12:00:07/);
    expect(i18n.date(null)).toBe('');
    expect(i18n.date('not a date')).toBe('');
  });
});
