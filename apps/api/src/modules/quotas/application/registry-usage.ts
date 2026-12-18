import { Inject, Injectable, Logger } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';

import { REGISTRY_STORAGE, type RegistryStorage } from '../../registries/application/ports';
import { manifestParts, RegistryTally } from '../domain/registry-size';

import { QUOTA_STORE, QUOTA_TRANSACTION, type QuotaStore, type QuotaTransaction } from './ports';

/** Repositories read per page of the registry's catalog, and at most in one pass. */
const CATALOG_PAGE = 100;
const MAX_REPOSITORIES = 100_000;
/** An application's repository: `<organization>/<application>` (ADR 0030). */
const APPLICATION_REPOSITORY = /^([0-9a-f-]{36})\/[0-9a-f-]{36}$/;

/** One organization's measure under way. */
interface Measure {
  readonly organizationId: string;
  readonly tally: RegistryTally;
  readonly startedAt: Date;
  failed: boolean;
}

/**
 * The registry storage of each organization (ADR 0037, section 6), read from the registry: the
 * sizes of the configurations and layers its tags name, each counted once for the organization.
 * Read again after each push and in the daily retention run. A measure that fails keeps the one
 * stored; a measure never replaces a later one. Calls to the registry hold no transaction.
 */
@Injectable()
export class RegistryUsage {
  private readonly logger = new Logger(RegistryUsage.name);

  constructor(
    @Inject(REGISTRY_STORAGE) private readonly registry: RegistryStorage,
    @Inject(QUOTA_STORE) private readonly store: QuotaStore,
    @Inject(QUOTA_TRANSACTION) private readonly transaction: QuotaTransaction,
  ) {}

  /** Measures one organization's images and stores the bytes. */
  async measure(organizationId: string, clock: () => Date = () => new Date()): Promise<number> {
    if (!isTenantId(organizationId)) throw new Error('not an organization');
    const measure: Measure = {
      organizationId,
      tally: new RegistryTally(),
      startedAt: clock(),
      failed: false,
    };
    const prefix = `${organizationId}/`;
    // The catalog is in name order: the organization's repositories come right after its prefix.
    let last = prefix;
    for (let read = 0; read < MAX_REPOSITORIES; read += CATALOG_PAGE) {
      const page = await this.registry.repositories(last, CATALOG_PAGE);
      for (const repository of page)
        if (repository.startsWith(prefix) && APPLICATION_REPOSITORY.test(repository))
          await this.repository(repository, measure.tally);
      const next = page.at(-1);
      if (next === undefined || next === last || !next.startsWith(prefix)) break;
      last = next;
    }
    await this.save(measure);
    return measure.tally.bytes;
  }

  /**
   * Measures every organization with images, in one pass over the catalog: the daily retention
   * run's. An organization whose repository cannot be read keeps the measure it had.
   */
  async measureAll(clock: () => Date = () => new Date()): Promise<{ organizations: number }> {
    let last: string | undefined;
    let current: Measure | undefined;
    let organizations = 0;
    const finish = async (measure: Measure | undefined) => {
      if (!measure || measure.failed) return;
      try {
        await this.save(measure);
        organizations++;
      } catch {
        // An organization deleted since its images were pushed has no row to hold a measure.
        this.logger.warn(
          { organizationId: measure.organizationId },
          'a registry measure was not stored',
        );
      }
    };
    for (let read = 0; read < MAX_REPOSITORIES; read += CATALOG_PAGE) {
      const page = await this.registry.repositories(last, CATALOG_PAGE);
      const next = page.at(-1);
      if (next === undefined || next === last) break;
      for (const repository of page) {
        const organizationId = APPLICATION_REPOSITORY.exec(repository)?.[1];
        if (!organizationId || !isTenantId(organizationId)) continue;
        if (current?.organizationId !== organizationId) {
          await finish(current);
          current = {
            organizationId,
            tally: new RegistryTally(),
            startedAt: clock(),
            failed: false,
          };
        }
        if (current.failed) continue;
        try {
          await this.repository(repository, current.tally);
        } catch {
          // The registry's errors may carry its details: never logged.
          current.failed = true;
          this.logger.warn({ repository }, 'a registry measure skipped an organization');
        }
      }
      last = next;
    }
    await finish(current);
    return { organizations };
  }

  /** Adds what each tag of the repository names, and what the manifests of an index name. */
  private async repository(repository: string, tally: RegistryTally): Promise<void> {
    const seen = new Set<string>();
    for (const tag of await this.registry.tags(repository)) {
      tally.manifest();
      const manifest = manifestParts(await this.registry.manifest(repository, tag));
      for (const blob of manifest.blobs) tally.add(blob);
      // An index names image manifests: a build's, and its attestations'. One level only.
      for (const digest of manifest.children) {
        if (seen.has(digest)) continue;
        seen.add(digest);
        tally.manifest();
        for (const blob of manifestParts(await this.registry.manifest(repository, digest)).blobs)
          tally.add(blob);
      }
    }
  }

  private save(measure: Measure): Promise<void> {
    return this.transaction.runTenant(measure.organizationId, () =>
      this.store.setRegistryBytes(measure.organizationId, measure.tally.bytes, measure.startedAt),
    );
  }
}
