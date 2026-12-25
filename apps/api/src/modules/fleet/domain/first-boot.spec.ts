import { firstBootScript, installerPins, pinsDigest } from './first-boot';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const pins = { installer: 'c'.repeat(64), amd64: A, arm64: B };
const target = { gatewayAddress: 'panel.example.com:7443', caFingerprint: `sha256:${A}` };
const reference = 'Ab0-_'.repeat(4) + 'xy';

describe('the first boot of an ordered server', () => {
  it('pins what the installer and the page pin', () => {
    // deploy/pairing-test.sh and the page's own spec expect the same digest for the same pins.
    expect(pinsDigest(target, pins)).toBe('ISr4OYKhfzKqUbxHEmZiKw');
  });

  it('checks the installer, then runs it, and holds no secret', () => {
    expect(firstBootScript('https://panel.example.com', pins, target, reference)).toBe(
      [
        '#!/bin/bash',
        'cd "$(mktemp -d)"',
        'curl -fsSo install.sh https://panel.example.com/install/cccccccccccc.sh',
        `echo '${'c'.repeat(64)}  install.sh' | sha256sum -c &&`,
        `sudo bash install.sh --origin https://panel.example.com --pairing ${reference}.ISr4OYKhfzKqUbxHEmZiKw`,
      ].join('\n'),
    );
    const ipv6 = { ...target, gatewayAddress: '[2001:db8::1]:7443' };
    expect(firstBootScript('https://[2001:db8::1]', pins, ipv6, reference)).toContain(
      "--origin 'https://[2001:db8::1]' ",
    );
  });

  it.each([
    ['http://panel.example.com', target, reference],
    ['https://panel.example.com/$(reboot)', target, reference],
    ['https://panel.example.com;reboot', target, reference],
    ['https://panel.example.com', { ...target, gatewayAddress: 'x:7443\nreboot' }, reference],
    ['https://panel.example.com', { ...target, caFingerprint: "sha256:'" }, reference],
    ['https://panel.example.com', target, `${reference}; reboot`],
    ['https://panel.example.com', target, `$(reboot)${'A'.repeat(13)}`],
  ])('is not made of %s, %j, %s', (origin, leads, named) => {
    expect(firstBootScript(origin, pins, leads, named)).toBeUndefined();
  });

  it('reads the checksums of a build, and nothing else', () => {
    expect(installerPins({ ...pins, note: 'more' })).toEqual(pins);
    for (const manifest of [null, 'x', [], {}, { ...pins, amd64: 'x' }, { ...pins, installer: 7 }])
      expect(installerPins(manifest)).toBeUndefined();
  });
});
