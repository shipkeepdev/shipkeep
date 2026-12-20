import { Inject, Injectable } from '@nestjs/common';
import {
  ConflictError,
  createEvent,
  NotFoundError,
  type Permission,
  type Secret,
} from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import {
  type BackupCredentials,
  type BackupLocation,
  type BackupLocationInput,
  backupLocation,
  type BackupRetention,
  type BackupTarget,
  backupTargetName,
  MAX_BACKUP_TARGETS,
} from '../domain/backup-target';

import {
  BACKUP_KEY_GENERATOR,
  BACKUP_SCHEDULE_STORE,
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  BACKUP_TARGET_TESTER,
  BACKUP_TRANSACTION,
  type BackupKeyGenerator,
  type BackupScheduleStore,
  type BackupStore,
  type BackupTargetStore,
  type BackupTargetTester,
  type BackupTransaction,
} from './ports';

/** Who administers the organization decides where its backups go (ADR 0038, section 6). */
const PERMISSION: Exclude<Permission, 'profile.read'> = 'organization.update';

/**
 * Where an organization's backups go (ADR 0038, section 6): buckets, their credentials and the key
 * pair each one's backups are encrypted to. A target is stored only once its credentials wrote,
 * read and deleted an object there. That test asks an outside service, so it runs between two
 * transactions, after the permission was checked and before it is checked again.
 *
 * An organization with targets has exactly one default: the first one, then the one its
 * administrators choose.
 */
@Injectable()
export class BackupTargetCommands {
  /** Organizations whose target is under test: one at a time each, since a storage may be slow. */
  private readonly testing = new Set<string>();

  constructor(
    @Inject(BACKUP_TARGET_STORE) private readonly store: BackupTargetStore,
    @Inject(BACKUP_STORE) private readonly backups: Pick<BackupStore, 'usesTarget'>,
    @Inject(BACKUP_SCHEDULE_STORE) private readonly schedules: Pick<BackupScheduleStore, 'count'>,
    @Inject(BACKUP_TARGET_TESTER) private readonly tester: BackupTargetTester,
    @Inject(BACKUP_KEY_GENERATOR) private readonly generateKeys: BackupKeyGenerator,
    @Inject(BACKUP_TRANSACTION) private readonly transaction: BackupTransaction,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly confirmations: ConfirmationVerifier,
    private readonly events: DomainEventBus,
  ) {}

  list(context: SecurityContext, organizationId: string): Promise<BackupTarget[]> {
    return this.scoped(context, organizationId, () => this.store.list(organizationId));
  }

  /**
   * Tests a bucket, makes its key pair and stores both. The answer holds the identity, the recovery
   * key, for the only time: nothing else returns it, and no event names it.
   */
  async create(
    context: SecurityContext,
    organizationId: string,
    input: BackupLocationInput & {
      readonly name: string;
      readonly retention: BackupRetention;
      readonly credentials: BackupCredentials;
    },
  ): Promise<{ target: BackupTarget; recoveryKey: Secret }> {
    const { retention, credentials } = input;
    const name = backupTargetName(input.name);
    const location = backupLocation(input);
    // Refused before the storage is asked anything; decided again when the target is stored.
    await this.scoped(context, organizationId, async () => {
      room(await this.store.list(organizationId), name);
    });
    await this.test(organizationId, location, credentials, retention);
    const keys = await this.generateKeys();
    return this.scoped(context, organizationId, async () => {
      await this.store.lock(organizationId);
      const existing = await this.store.list(organizationId);
      room(existing, name);
      const now = new Date();
      const target = await this.store.insert(
        organizationId,
        { ...location, name, retention, isDefault: existing.length === 0 },
        { credentials, keys },
        now,
      );
      await this.audit('backup_target.created', context, organizationId, target, now);
      return { target, recoveryKey: keys.identity };
    });
  }

  /**
   * Changes a target's name, its retention or its credentials. New credentials, or a change of who
   * deletes old backups, are tested first. Where it is never changes: backups are found there.
   */
  async update(
    context: SecurityContext,
    organizationId: string,
    id: string,
    input: {
      readonly name: string;
      readonly retention: BackupRetention;
      readonly credentials?: BackupCredentials | undefined;
    },
  ): Promise<BackupTarget> {
    const name = backupTargetName(input.name);
    const { retention } = input;
    const { current, credentials } = await this.scoped(context, organizationId, async () => {
      const target = found(await this.store.find(organizationId, id));
      const retests = retention !== target.retention;
      return {
        current: target,
        credentials:
          input.credentials ??
          (retests ? found(await this.store.credentials(organizationId, id)) : undefined),
      };
    });
    if (credentials) await this.test(organizationId, current, credentials, retention);
    else if (name === current.name) return current;
    return this.scoped(context, organizationId, async () => {
      await this.store.lock(organizationId);
      if ((await this.store.list(organizationId)).some((t) => t.name === name && t.id !== id))
        throw nameTaken();
      const now = new Date();
      const target = await this.store.update(
        organizationId,
        current,
        { name, retention, credentials: input.credentials, tested: credentials !== undefined },
        now,
      );
      if (!target) throw changed();
      await this.audit('backup_target.updated', context, organizationId, target, now);
      return target;
    });
  }

  /** Makes a target the one an environment uses unless it names another. */
  makeDefault(context: SecurityContext, organizationId: string, id: string): Promise<BackupTarget> {
    return this.scoped(context, organizationId, async () => {
      await this.store.lock(organizationId);
      const target = found(await this.store.find(organizationId, id));
      if (target.isDefault) return target;
      const now = new Date();
      await this.store.makeDefault(organizationId, id, now);
      const chosen = { ...target, isDefault: true, updatedAt: now };
      await this.audit('backup_target.default_changed', context, organizationId, chosen, now);
      return chosen;
    });
  }

  /**
   * Removes a target and its identity, with the confirmation of its typed name. The objects in the
   * bucket stay, and from then on only the recovery key reads them. The default goes last.
   */
  remove(
    context: SecurityContext,
    organizationId: string,
    id: string,
    confirmation: Secret,
  ): Promise<void> {
    return this.scoped(context, organizationId, async () => {
      await this.store.lock(organizationId);
      const targets = await this.store.list(organizationId);
      const target = found(targets.find((each) => each.id === id));
      if (target.isDefault && targets.length > 1)
        throw new ConflictError(
          'backup_target_is_default',
          'This is the default target: make another one the default first.',
        );
      // The server still writes there, and what it leaves could not be removed any more; or reads a
      // backup there, which only this target's key opens.
      if (await this.backups.usesTarget(id))
        throw new ConflictError(
          'backup_target_in_use',
          'A backup to this target, or a restore from it, is under way: wait until it ends first.',
        );
      // The last one: every schedule would go on without making a backup.
      if (target.isDefault && (await this.schedules.count(organizationId)) > 0)
        throw new ConflictError(
          'backup_target_scheduled',
          'Databases are backed up to this target on a schedule: remove their schedules, or add another target and make it the default, first.',
        );
      const now = new Date();
      const confirmationId = await this.confirmations.consume(
        confirmation,
        { organizationId, action: 'backup_target.delete', target: id },
        context.userId,
        now,
      );
      await this.store.remove(organizationId, id);
      await this.audit('backup_target.removed', context, organizationId, target, now, {
        confirmationId,
      });
    });
  }

  private async test(
    organizationId: string,
    location: BackupLocation,
    credentials: BackupCredentials,
    retention: BackupRetention,
  ): Promise<void> {
    if (this.testing.has(organizationId))
      throw new ConflictError(
        'backup_target_test_running',
        'Another target of this organization is being tested: wait for its answer.',
      );
    this.testing.add(organizationId);
    try {
      await this.tester.test(location, credentials, retention);
    } finally {
      this.testing.delete(organizationId);
    }
  }

  private scoped<T>(
    context: SecurityContext,
    organizationId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const scope = { organizationId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, PERMISSION, scope);
        return this.transaction.runTenant(organizationId, work);
      },
      { permission: PERMISSION, target: scope },
    );
  }

  /** Where it is and which version of its credentials it has: never a credential or a key. */
  private audit(
    type: string,
    context: SecurityContext,
    organizationId: string,
    target: BackupTarget,
    now: Date,
    extra: Readonly<Record<string, unknown>> = {},
  ): Promise<void> {
    return this.events.publish([
      createEvent({
        type,
        organizationId,
        actor: resourceActor(context),
        target: { type: 'backup_target', id: target.id },
        payload: {
          name: target.name,
          endpoint: target.endpoint,
          bucket: target.bucket,
          prefix: target.prefix,
          retention: target.retention,
          isDefault: target.isDefault,
          version: target.version,
          ...extra,
        },
        occurredAt: now,
      }),
    ]);
  }
}

/** Room for one more target, under a name that is free. */
function room(existing: readonly BackupTarget[], name: string): void {
  if (existing.some((target) => target.name === name)) throw nameTaken();
  if (existing.length >= MAX_BACKUP_TARGETS)
    throw new ConflictError(
      'backup_target_limit_reached',
      `An organization has at most ${String(MAX_BACKUP_TARGETS)} backup targets; remove one first.`,
    );
}

function found<T>(value: T | undefined): T {
  if (value === undefined) throw new NotFoundError('resource');
  return value;
}

function nameTaken(): ConflictError {
  return new ConflictError(
    'backup_target_name_taken',
    'Another backup target has this name; choose another one.',
  );
}

function changed(): ConflictError {
  return new ConflictError('backup_target_changed', 'The target changed meanwhile; retry.');
}
