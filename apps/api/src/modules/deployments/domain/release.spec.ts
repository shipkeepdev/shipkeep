import type { ShipkeepConfig } from '@shipkeep/config-schema';

import {
  assertRollbackTarget,
  assertSecretsSet,
  type DeploymentRecord,
  deploymentInProgress,
  imageInRegistry,
  type Release,
  releaseDraft,
  releaseImageGone,
  rollbackDraft,
} from './release';

const config = (overrides: Partial<ShipkeepConfig> = {}): ShipkeepConfig => ({
  version: 1,
  name: 'billing-api',
  build: { type: 'image', image: 'ghcr.io/acme/billing:1.4.2' },
  run: { port: 3000 },
  ...overrides,
});

describe('releaseDraft', () => {
  it('pulls the image, skips the build and runs a release step only when defined', () => {
    expect(releaseDraft(config())).toEqual({
      image: 'ghcr.io/acme/billing:1.4.2',
      plan: { build: false, release: false },
      secrets: [],
    });
    expect(releaseDraft(config({ release: { command: ['node', 'migrate.js'] } })).plan).toEqual({
      build: false,
      release: true,
    });
  });

  it('stops the previous release first with deploy.strategy: recreate (ADR 0038)', () => {
    const recreate = config({ deploy: { strategy: 'recreate' } });
    expect(releaseDraft(recreate).plan).toEqual({ build: false, release: false, recreate: true });
    const built = config({ build: { type: 'dockerfile' }, deploy: { strategy: 'recreate' } });
    expect(releaseDraft(built, { repository: 'cp.example.com/o/a' }).plan).toEqual({
      build: true,
      release: false,
      recreate: true,
    });
    expect(releaseDraft(config({ deploy: { strategy: 'rolling' } })).plan).toEqual({
      build: false,
      release: false,
    });
  });

  it('lists each referenced secret once, sorted', () => {
    expect(releaseDraft(config({ secrets: ['STRIPE_KEY', 'DATABASE_URL'] })).secrets).toEqual([
      'DATABASE_URL',
      'STRIPE_KEY',
    ]);
  });

  it('refuses sources that need a build', () => {
    expect(() => releaseDraft(config({ build: { type: 'dockerfile' } }))).toThrow(
      expect.objectContaining({ code: 'unsupported_application_source' }),
    );
  });
});

describe('assertSecretsSet', () => {
  it('names the missing secrets and passes when all are set', () => {
    expect(() => {
      assertSecretsSet(['A', 'B', 'C'], ['B']);
    }).toThrow(
      expect.objectContaining({ code: 'secrets_missing', details: { missing: ['A', 'C'] } }),
    );
    expect(() => {
      assertSecretsSet(['A'], ['A', 'B']);
    }).not.toThrow();
    expect(() => {
      assertSecretsSet([], []);
    }).not.toThrow();
  });
});

describe('deploymentInProgress', () => {
  it('is a conflict that may report the running state', () => {
    expect(deploymentInProgress('queued')).toMatchObject({
      kind: 'conflict',
      code: 'deployment_in_progress',
      details: { state: 'queued' },
    });
    expect(deploymentInProgress().details).toBeUndefined();
  });

  it('says when the last deployment ended but still puts the previous release back', () => {
    for (const state of ['failed', 'cancelled'] as const)
      expect(deploymentInProgress(state)).toMatchObject({
        kind: 'conflict',
        code: 'previous_release_restoring',
        details: { state },
      });
  });
});

describe('rollback', () => {
  const release = (overrides: Partial<Release> = {}): Release => ({
    id: 'r1',
    organizationId: 'o',
    applicationId: 'a',
    number: 1,
    image: 'ghcr.io/acme/billing:1.4.2',
    imageDigest: `sha256:${'a'.repeat(64)}`,
    config: config({ release: { command: ['migrate'] }, secrets: ['B', 'A', 'B'] }),
    configSha: 'c'.repeat(64),
    commitSha: null,
    createdBy: null,
    createdAt: new Date(0),
    ...overrides,
  });
  const deployment = (state: DeploymentRecord['state'], releaseId = 'r1'): DeploymentRecord => ({
    id: `d-${releaseId}`,
    organizationId: 'o',
    applicationId: 'a',
    releaseId,
    state,
    plan: { build: false, release: false },
    trigger: 'manual',
    actorId: null,
    startedAt: new Date(0),
    finishedAt: null,
    error: null,
  });

  it('copies the release but never replays its release command', () => {
    expect(rollbackDraft(release())).toEqual({
      image: 'ghcr.io/acme/billing:1.4.2',
      plan: { build: false, release: false },
      secrets: ['A', 'B'],
    });
    // Its own strategy applies, not the one of the release it replaces (ADR 0038).
    const recreate = config({ deploy: { strategy: 'recreate' } });
    expect(rollbackDraft(release({ config: recreate })).plan).toEqual({
      build: false,
      release: false,
      recreate: true,
    });
  });

  it('refuses a release that never resolved its image', () => {
    expect(() => rollbackDraft(release({ imageDigest: null }))).toThrow(
      expect.objectContaining({ code: 'release_not_deployable' }),
    );
  });

  // #729: the image a rollback needs the installation's registry to hold still.
  it("finds a built release's image in the application's repository of the registry", () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const built = release({ image: 'cp.example.com/o1/a1:7' });
    expect(imageInRegistry(built, 'cp.example.com', 'o1/a1')).toEqual({
      repository: 'o1/a1',
      tag: '7',
      digest,
    });
    // A registry on another port, as the control plane's name may carry one.
    expect(
      imageInRegistry(
        release({ image: 'cp.example.com:8443/o1/a1:7' }),
        'cp.example.com:8443',
        'o1/a1',
      ),
    ).toEqual({ repository: 'o1/a1', tag: '7', digest });
  });

  it('leaves alone an image anywhere else, and one never resolved', () => {
    // An image application's, which its own registry serves.
    expect(imageInRegistry(release(), 'cp.example.com', 'o1/a1')).toBeUndefined();
    // Another application's repository, another registry, or the registry's name in a path.
    for (const image of [
      'cp.example.com/o1/a2:7',
      'cp.example.com.evil.example/o1/a1:7',
      'docker.io/cp.example.com/o1/a1:7',
      'cp.example.com:5000/o1/a1:7',
      'o1/a1:7',
      // A build always names its image by a tag, the release's number.
      `cp.example.com/o1/a1@sha256:${'a'.repeat(64)}`,
      'not a reference',
    ])
      expect(imageInRegistry(release({ image }), 'cp.example.com', 'o1/a1')).toBeUndefined();
    expect(
      imageInRegistry(
        release({ image: 'cp.example.com/o1/a1:7', imageDigest: null }),
        'cp.example.com',
        'o1/a1',
      ),
    ).toBeUndefined();
  });

  it('refuses a rollback whose image is gone with a stable code and what to do', () => {
    const refusal = releaseImageGone(7);
    expect(refusal).toMatchObject({ code: 'release_image_gone', details: { release: 7 } });
    expect(refusal.message).toContain('next deployment');
  });

  it('accepts only versions that ran and are not serving', () => {
    const serving = deployment('succeeded', 'r2');
    expect(() => {
      assertRollbackTarget(deployment('succeeded'), serving);
    }).not.toThrow();
    expect(() => {
      assertRollbackTarget(deployment('rolled_back'), serving);
    }).not.toThrow();
    for (const state of ['failed', 'cancelled', 'queued', 'switching'] as const)
      expect(() => {
        assertRollbackTarget(deployment(state), serving);
      }).toThrow(expect.objectContaining({ code: 'rollback_target_invalid' }));
    expect(() => {
      assertRollbackTarget(deployment('succeeded', 'r2'), serving);
    }).toThrow(expect.objectContaining({ code: 'release_already_serving' }));
  });
});
