import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';

import { shortDate } from '../dashboard/format';
import { type EnvironmentRef } from '../delivery/delivery-api';
import { MutationRunner } from '../identity/mutation-runner';
import { I18n, T } from '../ui/i18n';
import { ConfirmByName } from '../workspace/confirm-by-name';

import { type AnyBackup, DatabaseApi } from './database-api';
import { refusalOf } from './database-view';
import { VolumeApi } from './volume-api';

/**
 * Deletes a backup once the name of its database is typed (ADR 0038, section 8; SPEC 3.6). The
 * archive goes with it only where Shipkeep is the one that removes archives, and the text says
 * which. Whoever opens this shows what it answers.
 */
@Component({
  selector: 'sk-backup-removal',
  imports: [ConfirmByName, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (problem(); as text) {
      <div class="alert mb-3" role="alert">{{ text | t }}</div>
    }
    <sk-confirm-by-name
      [heading]="i18n.t('Delete the backup of {at}', { at: at() })"
      [resourceName]="name()"
      [fieldLabel]="i18n.t(ofVolume() ? 'Volume name' : 'Database name')"
      [actionLabel]="i18n.t('Delete the backup')"
      [busyLabel]="i18n.t('Deleting…')"
      [keepLabel]="i18n.t('Keep the backup')"
      [typeLabel]="
        i18n.t(
          ofVolume()
            ? 'This cannot be undone. Type the name of its volume to confirm:'
            : 'This cannot be undone. Type the name of its database to confirm:'
        )
      "
      [busy]="runner.busy()"
      [blocked]="!!runner.cooldown()"
      (confirmed)="remove($event)"
      (cancelled)="closed.emit()"
    >
      <p>{{ text() | t: { bucket: backup().destination.bucket } }}</p>
      @if (last()) {
        <p class="my-2 text-amber">
          {{
            (ofVolume()
              ? 'It is the last good backup of this volume: nothing else could bring its files back.'
              : 'It is the last good backup of this database: nothing else could bring its data back.'
            ) | t
          }}
        </p>
      }
    </sk-confirm-by-name>
  `,
})
export class BackupRemoval {
  private readonly api = inject(DatabaseApi);
  private readonly volumes = inject(VolumeApi);
  protected readonly runner = inject(MutationRunner);
  protected readonly i18n = inject(I18n);
  readonly environment = input.required<EnvironmentRef>();
  readonly backup = input.required<AnyBackup>();
  /** No other backup of its database is good. */
  readonly last = input(false);
  readonly removed = output();
  readonly closed = output();

  protected readonly ofVolume = computed(() => this.backup().subject === 'volume');
  /** What a person types: the name of what it copied. */
  protected readonly name = computed(() => {
    const { databaseName, volumeName } = this.backup();
    return databaseName ?? volumeName ?? '';
  });
  protected readonly at = computed(() => shortDate(this.backup().createdAt));
  protected readonly text = computed(() => {
    const { state, destination } = this.backup();
    if (state !== 'succeeded') return 'It holds nothing: only its line goes.';
    return destination.retention === 'shipkeep'
      ? 'Its archive is deleted from the bucket {bucket}: it can be restored no more.'
      : 'Only its line goes: its archive stays in the bucket {bucket}, where Shipkeep no longer reaches it.';
  });
  protected readonly problem = computed(
    () => refusalOf(this.runner.problemCode()) ?? this.runner.problem(),
  );

  protected async remove(name: string): Promise<void> {
    const backup = this.backup();
    // A refusal changed nothing, so the next try is a new one.
    if (this.runner.restartRequired()) this.runner.reset();
    const outcome = await this.runner.run({ backup: backup.id, name }, () =>
      (this.ofVolume() ? this.volumes : this.api).removeBackup(this.environment(), backup.id, name),
    );
    if (outcome.ok) this.removed.emit();
  }
}
