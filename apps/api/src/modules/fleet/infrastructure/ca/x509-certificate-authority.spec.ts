import { createPublicKey, randomBytes, verify, X509Certificate } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as x509 from '@peculiar/x509';

import type { AppConfig } from '../../../../platform/config/app-config';
import type { DomainEvent } from '@shipkeep/domain';

import { EnvelopeService } from '../../../../platform/crypto/envelope.service';
import { DomainEventBus } from '../../../../platform/events/domain-event-bus';
import {
  MemoryDataKeyStore,
  MemoryInstallationKeyStore as MemoryInstallationKeys,
} from '../../../../testing/memory-stores';

import {
  CsrError,
  generateEd25519KeyPair,
  importPrivateKey,
  importPublicKey,
  SIGNING_ALGORITHM,
} from './x509';
import { X509CertificateAuthority } from './x509-certificate-authority';

async function envelope(): Promise<EnvelopeService> {
  const path = join(await mkdtemp(join(tmpdir(), 'shipkeep-ca-')), 'kek');
  await writeFile(path, randomBytes(32), { mode: 0o400 });
  const service = new EnvelopeService(
    { get: () => path } as unknown as AppConfig,
    new MemoryDataKeyStore(),
  );
  await service.onModuleInit();
  return service;
}

async function csrFor(keys = generateEd25519KeyPair()): Promise<string> {
  const pair = await keys;
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: 'CN=whatever-the-agent-claims',
    keys: {
      publicKey: await importPublicKey(pair.publicKeyPem),
      privateKey: await importPrivateKey(pair.privateKeyPem),
    },
    signingAlgorithm: SIGNING_ALGORITHM,
    extensions: [
      new x509.SubjectAlternativeNameExtension([
        { type: 'url', value: 'spiffe://shipkeep/evil/node/evil' },
      ]),
    ],
  });
  return csr.toString('pem');
}

const inline = {
  run: <T>(work: () => Promise<T>) => work(),
  runTenant: <T>(_organizationId: string, work: () => Promise<T>) => work(),
  runEnrollment: <T>(_tokenHash: string, work: () => Promise<T>) => work(),
};

const org = '0192f0c0-0000-7000-8000-0000000000aa';
const nodeId = '0192f0c0-0000-7000-8000-0000000000bb';

describe('X509CertificateAuthority', () => {
  it('creates the CA, confirmation and registry keys once and stores private keys encrypted', async () => {
    const store = new MemoryInstallationKeys();
    const env = await envelope();
    const bus = new DomainEventBus();
    const published: DomainEvent[] = [];
    bus.subscribe(async (event) => {
      published.push(event);
      await Promise.resolve();
    });
    const ca = new X509CertificateAuthority(store, env, bus, inline);
    await ca.onApplicationBootstrap();
    expect(published.map((event) => [event.type, event.actor.kind, event.payload['kind']])).toEqual(
      [
        ['fleet.installation_key.created', 'system', 'ca'],
        ['fleet.installation_key.created', 'system', 'confirmation'],
        ['fleet.installation_key.created', 'system', 'registry'],
      ],
    );
    expect(JSON.stringify(published)).not.toContain('PRIVATE KEY');

    expect(store.keys.size).toBe(3);
    // The registry's tokens are signed with an Ed25519 key, published as a JWK for Distribution.
    const registry = await ca.registryKey();
    expect(registry.jwk).toMatchObject({ kty: 'OKP', crv: 'Ed25519' });
    expect(registry.keyId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const signed = await ca.signRegistryToken(Buffer.from('header.claims'));
    expect(
      verify(
        null,
        Buffer.from('header.claims'),
        createPublicKey({ key: { ...registry.jwk }, format: 'jwk' }),
        signed,
      ),
    ).toBe(true);
    const caKey = store.keys.get('ca');
    expect(caKey?.certificatePem).toContain('BEGIN CERTIFICATE');
    expect(caKey?.privateKeyEnc.toString('utf8')).not.toContain('PRIVATE KEY');
    expect(store.keys.get('confirmation')?.publicKeyPem).toContain('BEGIN PUBLIC KEY');
    expect(await ca.caFingerprint()).toMatch(/^sha256:[0-9a-f]{64}$/);

    const parsed = new X509Certificate(await ca.caCertificatePem());
    expect(parsed.subject).toBe('CN=Shipkeep Installation CA');
    expect(parsed.ca).toBe(true);

    // A second start reuses the stored keys.
    const again = new X509CertificateAuthority(store, env, new DomainEventBus(), inline);
    await again.onApplicationBootstrap();
    expect(store.inserts).toBe(3);
    expect(published).toHaveLength(3);
    expect(await again.caFingerprint()).toBe(await ca.caFingerprint());
  });

  it('fails startup and keeps no key when the creation cannot be audited', async () => {
    const store = new MemoryInstallationKeys();
    const bus = new DomainEventBus();
    bus.subscribe(() => Promise.reject(new Error('audit store down')));
    // Emulates the rollback of a real transaction: whatever the work inserted is undone.
    const rollback = {
      ...inline,
      run: async <T>(work: () => Promise<T>): Promise<T> => {
        try {
          return await work();
        } catch (error: unknown) {
          store.keys.clear();
          throw error;
        }
      },
    };
    const ca = new X509CertificateAuthority(store, await envelope(), bus, rollback);
    await expect(ca.onApplicationBootstrap()).rejects.toThrow('audit store down');
    expect(store.keys.size).toBe(0);
  });

  it('issues a 30-day client certificate with the identity it decides, not the CSR', async () => {
    const ca = new X509CertificateAuthority(
      new MemoryInstallationKeys(),
      await envelope(),
      new DomainEventBus(),
      inline,
    );
    await ca.onApplicationBootstrap();

    const issued = await ca.issueNodeCertificate(await csrFor(), { organizationId: org, nodeId });
    const cert = new X509Certificate(issued.certificatePem);
    const caCert = new X509Certificate(await ca.caCertificatePem());

    expect(cert.checkIssued(caCert)).toBe(true);
    expect(cert.verify(caCert.publicKey)).toBe(true);
    expect(cert.subject).toBe(`CN=${nodeId}`);
    expect(cert.subjectAltName).toBe(`URI:spiffe://shipkeep/${org}/node/${nodeId}`);
    expect(cert.subjectAltName).not.toContain('evil');
    expect(cert.keyUsage).toContain('1.3.6.1.5.5.7.3.2'); // clientAuth
    expect(cert.ca).toBe(false);
    expect(issued.serial).toMatch(/^[0-9a-f]{32}$/);
    expect(cert.serialNumber.toLowerCase().replace(/^0+/, '')).toBe(
      issued.serial.replace(/^0+/, ''),
    );
    // Backdated for clock skew; the useful lifetime still runs 30 days from issuance.
    expect(issued.notAfter.getTime() - issued.notBefore.getTime()).toBe(30 * 864e5 + 5 * 60_000);
    expect(issued.notBefore.getTime()).toBeLessThanOrEqual(Date.now() - 4 * 60_000);
    expect(new Date(cert.validFrom).getTime()).toBeLessThanOrEqual(Date.now() - 4 * 60_000);
  });

  it('issues distinct serials and keeps the node public key', async () => {
    const ca = new X509CertificateAuthority(
      new MemoryInstallationKeys(),
      await envelope(),
      new DomainEventBus(),
      inline,
    );
    await ca.onApplicationBootstrap();
    const keys = await generateEd25519KeyPair();
    const a = await ca.issueNodeCertificate(await csrFor(Promise.resolve(keys)), {
      organizationId: org,
      nodeId,
    });
    const b = await ca.issueNodeCertificate(await csrFor(Promise.resolve(keys)), {
      organizationId: org,
      nodeId,
    });
    expect(a.serial).not.toBe(b.serial);
    const pub = new X509Certificate(a.certificatePem).publicKey.export({
      type: 'spki',
      format: 'pem',
    });
    expect(String(pub).replace(/\s/g, '')).toBe(keys.publicKeyPem.replace(/\s/g, ''));
  });

  it('rejects malformed, forged and non-Ed25519 requests', async () => {
    const ca = new X509CertificateAuthority(
      new MemoryInstallationKeys(),
      await envelope(),
      new DomainEventBus(),
      inline,
    );
    await ca.onApplicationBootstrap();
    const identity = { organizationId: org, nodeId };

    await expect(ca.issueNodeCertificate('garbage', identity)).rejects.toThrow(CsrError);
    await expect(
      ca.issueNodeCertificate(
        '-----BEGIN CERTIFICATE REQUEST-----\nAAAA\n-----END CERTIFICATE REQUEST-----',
        identity,
      ),
    ).rejects.toThrow(CsrError);

    // Flip one bit of the signature (the last DER byte) of a valid CSR. Editing base64 text
    // instead is flaky: lenient decoders can ignore the change when the last byte is zero.
    const der = Buffer.from(
      (await csrFor()).replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''),
      'base64',
    );
    der.writeUInt8(der.readUInt8(der.length - 1) ^ 0x01, der.length - 1);
    const body = (der.toString('base64').match(/.{1,64}/g) ?? []).join('\n');
    const forged = `-----BEGIN CERTIFICATE REQUEST-----\n${body}\n-----END CERTIFICATE REQUEST-----`;
    await expect(ca.issueNodeCertificate(forged, identity)).rejects.toThrow(CsrError);

    // A request signed with an RSA key.
    const { webcrypto } = await import('node:crypto');
    const rsa = await webcrypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify'],
    );
    const rsaCsr = await x509.Pkcs10CertificateRequestGenerator.create({
      name: 'CN=rsa',
      keys: rsa,
      signingAlgorithm: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    });
    await expect(ca.issueNodeCertificate(rsaCsr.toString('pem'), identity)).rejects.toThrow(
      /Ed25519/,
    );
  });

  it('loads the keys once for callers that come before its own bootstrap hook', async () => {
    // Another module's bootstrap hook (the registry's JWKS file) may run first: Nest orders
    // modules by their imports, which change.
    const store = new MemoryInstallationKeys();
    const bus = new DomainEventBus();
    const published: DomainEvent[] = [];
    bus.subscribe(async (event) => {
      published.push(event);
      await Promise.resolve();
    });
    const ca = new X509CertificateAuthority(store, await envelope(), bus, inline);
    const [registry, pem] = await Promise.all([ca.registryKey(), ca.caCertificatePem()]);
    await ca.onApplicationBootstrap();
    expect(registry.keyId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pem).toContain('BEGIN CERTIFICATE');
    expect(await ca.publicKeyPem()).toContain('BEGIN PUBLIC KEY');
    expect(store.inserts).toBe(3);
    expect(published).toHaveLength(3);
  });

  it('tries a failed load again at the next call', async () => {
    const store = new MemoryInstallationKeys();
    const bus = new DomainEventBus();
    let down = true;
    bus.subscribe(() => (down ? Promise.reject(new Error('audit store down')) : Promise.resolve()));
    const rollback = {
      ...inline,
      run: async <T>(work: () => Promise<T>): Promise<T> => {
        try {
          return await work();
        } catch (error: unknown) {
          store.keys.clear();
          throw error;
        }
      },
    };
    const ca = new X509CertificateAuthority(store, await envelope(), bus, rollback);
    await expect(ca.registryKey()).rejects.toThrow('audit store down');
    down = false;
    expect((await ca.registryKey()).keyId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(store.keys.size).toBe(3);
  });

  it('issues separate server-only credentials for DNS names and IP addresses', async () => {
    const ca = new X509CertificateAuthority(
      new MemoryInstallationKeys(),
      await envelope(),
      new DomainEventBus(),
      inline,
    );
    await ca.onApplicationBootstrap();
    const root = new X509Certificate(await ca.caCertificatePem());
    for (const host of ['gateway.example.com', '127.0.0.1']) {
      const credentials = await ca.gatewayCredentials(host);
      const leaf = new X509Certificate(credentials.cert);
      expect(leaf.verify(root.publicKey)).toBe(true);
      expect(leaf.ca).toBe(false);
      expect(leaf.keyUsage).toEqual(['1.3.6.1.5.5.7.3.1']);
      expect(host === '127.0.0.1' ? leaf.checkIP(host) : leaf.checkHost(host)).toBe(host);
      expect(JSON.stringify(credentials)).not.toContain('PRIVATE KEY');
      // Backdated so agents whose clock runs a few minutes behind still accept it.
      expect(new Date(leaf.validFrom).getTime()).toBeLessThanOrEqual(Date.now() - 4 * 60_000);
    }
  });
});
