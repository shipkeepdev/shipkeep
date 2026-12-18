import { createHash, createPublicKey, sign, verify } from 'node:crypto';

import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { EnvelopeService } from '../../../../platform/crypto/envelope.service';
import { DomainEventBus } from '../../../../platform/events/domain-event-bus';
import {
  type CertificateAuthority,
  type ConfirmationKeyProvider,
  FLEET_TRANSACTION,
  type FleetTransaction,
  type IssuedCertificate,
  type RegistryPublicKey,
  type RegistryTokenKeyProvider,
} from '../../application/ports';
import { installationKeyCreated } from '../../domain/events';
import { nodeSpiffeId } from '../../domain/node';

import {
  INSTALLATION_KEY_STORE,
  type InstallationKeyKind,
  type InstallationKeyStore,
  type StoredInstallationKey,
} from './installation-key-store';
import {
  certificateFingerprint,
  CLOCK_SKEW_ALLOWANCE_MS,
  createCaCertificate,
  createGatewayCertificate,
  createNodeCertificate,
  generateEd25519KeyPair,
  NODE_CERT_VALIDITY_MS,
  randomSerial,
  verifyCsr,
} from './x509';

const KEY_SCOPE = 'installation:keys';

function publicKeyFingerprint(publicKeyPem: string): string {
  return `sha256:${createHash('sha256').update(publicKeyPem.trim()).digest('hex')}`;
}

/** The JWK and key id Distribution matches a token's `kid` against. */
function registryPublicKey(publicKeyPem: string): RegistryPublicKey {
  const key = createPublicKey(publicKeyPem);
  const jwk = key.export({ format: 'jwk' });
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string')
    throw new Error('the registry key is not an Ed25519 key');
  const der = key.export({ type: 'spki', format: 'der' });
  return {
    keyId: createHash('sha256').update(der).digest('base64url'),
    jwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x },
  };
}

interface LoadedKey {
  certificatePem: string | null;
  publicKeyPem: string;
  privateKeyPem: Secret;
}

/**
 * The installation CA and the confirmation signing key (SPEC sections 3.2 and 3.6). Both key
 * pairs are created on first start, stored with their private half encrypted by the KEK, and
 * never leave this class unencrypted.
 *
 * Keys are loaded at application bootstrap rather than module init: every `onModuleInit` (the
 * audit recorder's subscription included) has run by then, so the creation event is recorded.
 * They load once, by this class's own bootstrap hook or by the first caller, whichever comes
 * first: another module's bootstrap hook may need them before this one runs, since Nest's order
 * between modules follows their imports, which change. No caller runs at module init.
 */
@Injectable()
export class X509CertificateAuthority
  implements
    CertificateAuthority,
    ConfirmationKeyProvider,
    RegistryTokenKeyProvider,
    OnApplicationBootstrap
{
  private readonly logger = new Logger(X509CertificateAuthority.name);
  private ca: LoadedKey | undefined;
  private confirmation: LoadedKey | undefined;
  private registry: (LoadedKey & { public: RegistryPublicKey }) | undefined;
  private loading: Promise<void> | undefined;

  constructor(
    @Inject(INSTALLATION_KEY_STORE) private readonly store: InstallationKeyStore,
    private readonly envelope: EnvelopeService,
    private readonly events: DomainEventBus,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.loaded();
  }

  /** Loads, or creates, the three keys once; a load that fails is tried again by the next call. */
  private loaded(): Promise<void> {
    this.loading ??= this.load().catch((error: unknown) => {
      this.loading = undefined;
      throw error;
    });
    return this.loading;
  }

  private async load(): Promise<void> {
    const ca = await this.loadOrCreate('ca');
    if (!ca.certificatePem) throw new Error('CA has no certificate');
    this.ca = ca;
    this.confirmation = await this.loadOrCreate('confirmation');
    const registry = await this.loadOrCreate('registry');
    this.registry = { ...registry, public: registryPublicKey(registry.publicKeyPem) };
    // From the key loaded here: caFingerprint() would wait for this very load.
    const caFingerprint = certificateFingerprint(ca.certificatePem);
    this.logger.log({ caFingerprint }, 'installation CA ready');
  }

  async caCertificatePem(): Promise<string> {
    const ca = await this.requireCa();
    if (!ca.certificatePem) throw new Error('CA has no certificate');
    return ca.certificatePem;
  }

  async caFingerprint(): Promise<string> {
    return certificateFingerprint(await this.caCertificatePem());
  }

  async gatewayCredentials(hostname: string): Promise<{ cert: string; key: Secret; ca: string }> {
    const ca = await this.requireCa();
    const keys = await generateEd25519KeyPair();
    const caPem = await this.caCertificatePem();
    return {
      cert: await createGatewayCertificate(caPem, ca.privateKeyPem.expose(), keys, hostname),
      key: new Secret(keys.privateKeyPem),
      ca: caPem,
    };
  }

  async publicKeyPem(): Promise<string> {
    return (await this.requireConfirmation()).publicKeyPem;
  }

  /** Ed25519 signature of a confirmation token's signing input (SPEC 3.6). */
  async signConfirmation(input: Uint8Array): Promise<Uint8Array> {
    const key = await this.requireConfirmation();
    return sign(null, input, key.privateKeyPem.expose());
  }

  async verifyConfirmation(input: Uint8Array, signature: Uint8Array): Promise<boolean> {
    const key = await this.requireConfirmation();
    return verify(null, input, key.publicKeyPem, signature);
  }

  async registryKey(): Promise<RegistryPublicKey> {
    await this.loaded();
    if (!this.registry) throw new Error('installation keys not loaded yet');
    return this.registry.public;
  }

  /** Ed25519 signature of a registry token's signing input (ADR 0030). */
  async signRegistryToken(input: Uint8Array): Promise<Uint8Array> {
    await this.loaded();
    if (!this.registry) throw new Error('installation keys not loaded yet');
    return sign(null, input, this.registry.privateKeyPem.expose());
  }

  private async requireConfirmation(): Promise<LoadedKey> {
    await this.loaded();
    if (!this.confirmation) throw new Error('installation keys not loaded yet');
    return this.confirmation;
  }

  async issueNodeCertificate(
    csrPem: string,
    identity: { organizationId: string; nodeId: string },
  ): Promise<IssuedCertificate> {
    const ca = await this.requireCa();
    const nodePublicKey = await verifyCsr(csrPem);
    const issuedAt = Date.now();
    const notBefore = new Date(issuedAt - CLOCK_SKEW_ALLOWANCE_MS);
    const notAfter = new Date(issuedAt + NODE_CERT_VALIDITY_MS);
    const serial = randomSerial();
    const certificatePem = await createNodeCertificate({
      caCertificatePem: await this.caCertificatePem(),
      caPrivateKeyPem: ca.privateKeyPem.expose(),
      nodePublicKey,
      nodeId: identity.nodeId,
      spiffeId: nodeSpiffeId(identity.organizationId, identity.nodeId),
      notBefore,
      notAfter,
      serial,
    });
    return { certificatePem, serial, notBefore, notAfter };
  }

  private async requireCa(): Promise<LoadedKey> {
    await this.loaded();
    if (!this.ca) throw new Error('installation keys not loaded yet');
    return this.ca;
  }

  private async loadOrCreate(kind: InstallationKeyKind): Promise<LoadedKey> {
    let stored = await this.store.find(kind);
    if (!stored) {
      const created = await this.create(kind);
      try {
        // The key and its audit row commit together (rule 6): no unaudited CA can exist.
        await this.transaction.run(async () => {
          await this.store.insert(created);
          await this.events.publish([
            installationKeyCreated({
              keyId: created.id,
              kind,
              publicKeyFingerprint: publicKeyFingerprint(created.publicKeyPem),
            }),
          ]);
        });
        stored = created;
        this.logger.log({ kind }, 'installation key created');
      } catch (error: unknown) {
        // Another instance won the race: use its key, never a second CA. Anything else (an audit
        // failure included) left nothing behind and fails startup.
        stored = await this.store.find(kind);
        if (!stored) throw error;
      }
    }
    const privateKeyPem = await this.envelope.decryptFor(
      KEY_SCOPE,
      `private_key:${kind}`,
      stored.privateKeyEnc,
    );
    return {
      certificatePem: stored.certificatePem,
      publicKeyPem: stored.publicKeyPem,
      privateKeyPem: new Secret(privateKeyPem.toString('utf8')),
    };
  }

  private async create(kind: InstallationKeyKind): Promise<StoredInstallationKey & { id: string }> {
    const now = new Date();
    const keys = await generateEd25519KeyPair();
    const certificatePem = kind === 'ca' ? await createCaCertificate(keys, now) : null;
    return {
      id: uuidv7(),
      kind,
      certificatePem,
      publicKeyPem: keys.publicKeyPem,
      privateKeyEnc: await this.envelope.encryptFor(
        KEY_SCOPE,
        `private_key:${kind}`,
        Buffer.from(keys.privateKeyPem, 'utf8'),
      ),
      notAfter: kind === 'ca' ? new Date(now.getTime() + 10 * 365 * 864e5) : null,
      createdAt: now,
    };
  }
}
