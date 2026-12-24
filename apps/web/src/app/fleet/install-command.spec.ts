import { pairingCommand, pinsDigest } from './install-command';

const origin = 'https://panel.example.com';
const manifest = {
  installer: `0123456789ab${'c'.repeat(52)}`,
  amd64: 'a'.repeat(64),
  arm64: 'b'.repeat(64),
};
const opened = {
  gatewayAddress: 'panel.example.com:7443',
  caFingerprint: `sha256:${'a'.repeat(64)}`,
  reference: 'Zk3vQ0xTq8mB2nWc7LrYdA',
};

describe('the command of a pairing', () => {
  it('pins the digest that deploy/install.sh computes', async () => {
    // The same vector as deploy/pairing-test.sh: a difference would refuse every server.
    expect(await pinsDigest(opened, manifest)).toBe('ISr4OYKhfzKqUbxHEmZiKw');
    for (const other of [
      { ...opened, gatewayAddress: 'panel.example.com:7444' },
      { ...opened, caFingerprint: `sha256:${'b'.repeat(64)}` },
    ])
      expect(await pinsDigest(other, manifest)).not.toBe('ISr4OYKhfzKqUbxHEmZiKw');
    expect(await pinsDigest(opened, { amd64: manifest.arm64, arm64: manifest.amd64 })).not.toBe(
      'ISr4OYKhfzKqUbxHEmZiKw',
    );
  });

  it('is four readable lines, which check the script before running it', async () => {
    const { script, command, firstBoot } = await pairingCommand(origin, manifest, opened);
    // cloud-init runs what starts with an interpreter: the same lines, and nothing more.
    expect(firstBoot).toBe(`#!/bin/bash\n${command}`);
    expect({ script, command }).toEqual({
      script: 'https://panel.example.com/install/0123456789ab.sh',
      command: `cd "$(mktemp -d)"
curl -fsSo install.sh https://panel.example.com/install/0123456789ab.sh
echo '0123456789ab${'c'.repeat(52)}  install.sh' | sha256sum -c &&
sudo bash install.sh --origin https://panel.example.com --pairing Zk3vQ0xTq8mB2nWc7LrYdA.ISr4OYKhfzKqUbxHEmZiKw`,
    });
  });

  it('quotes an IPv6 address, whose brackets some shells expand', async () => {
    const { command } = await pairingCommand('https://[2001:db8::1]:8443', manifest, opened);
    expect(command).toContain("install.sh 'https://[2001:db8::1]:8443/install/0123456789ab.sh'\n");
    expect(command).toContain("--origin 'https://[2001:db8::1]:8443' --pairing");
  });

  it.each([
    ['HTTP', { origin: 'http://panel.example.com' }],
    ['an origin with a command', { origin: 'https://panel.example.com$(id)' }],
    ['an origin with a line', { origin: 'https://panel.example.com\n' }],
    ['a malformed installer', { manifest: { ...manifest, installer: "'; id; '" } }],
    ['no manifest', { manifest: null }],
    ['a gateway with a command', { opened: { ...opened, gatewayAddress: '`id`:7443' } }],
    ['a malformed fingerprint', { opened: { ...opened, caFingerprint: 'sha256:zz' } }],
    ['a malformed reference', { opened: { ...opened, reference: 'a b; id #aaaaaaaaaaaaa' } }],
  ])('is not made from %s', async (_name, given) => {
    const input = { origin, manifest, opened, ...given };
    await expect(pairingCommand(input.origin, input.manifest, input.opened)).rejects.toThrow();
  });
});
