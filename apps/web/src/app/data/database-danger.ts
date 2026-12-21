import { ChangeDetectionStrategy, Component, inject, input, output, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { type EnvironmentRef } from '../delivery/delivery-api';
import { type Text } from '../delivery/deployment-view';
import { IdentityRequestError, type NamedApplication } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { I18n, T } from '../ui/i18n';
import { ConfirmByName } from '../workspace/confirm-by-name';

import { type Database, type DatabaseAction, DatabaseApi } from './database-api';
import { ago, keptText } from './backup-view';
import { refusalOf } from './database-view';

/**
 * The danger zone of a database (ADR 0038, section 8). Stopping it asks once more in place, since
 * the apps lose their connection; deleting it takes its data, and asks for its name, which the
 * control plane checks before it issues the confirmation.
 */
@Component({
  selector: 'sk-database-danger',
  imports: [ConfirmByName, RouterLink, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-3.5' },
  template: `
    @if (inUse(); as apps) {
      <!-- Each app that holds the database opens from here: that is where it is changed. -->
      <div class="alert" role="alert">
        {{ 'These apps use this database:' | t }}
        @for (app of apps; track app.name; let last = $last) {
          <a class="underline underline-offset-2" [routerLink]="app.link">{{ app.name }}</a
          >{{ last ? '.' : ',' }}
        }
        {{
          'Remove it from their configuration and deploy them, or stop them, then delete it.' | t
        }}
      </div>
    } @else if (refusal() ?? runner.problem(); as problem) {
      <div class="alert" role="alert">{{ problem | t }}</div>
    }
    <div class="overflow-hidden rounded-2xl border border-[rgb(255_92_92/35%)] bg-black">
      <div class="flex items-center justify-between gap-4 px-5 py-4 max-sm:flex-wrap">
        <div class="min-w-0 flex-1">
          <div class="text-[13.5px]">{{ 'Stop the database' | t }}</div>
          <div class="mt-[3px] text-[12px] text-mute2">
            {{
              (can('stop')
                ? 'Linked apps lose their connection. Its data, its address and its place on the server are kept.'
                : underway()
                  ? 'An operation is under way.'
                  : 'It does not run: start it from the top of the page.'
              ) | t
            }}
          </div>
        </div>
        @if (stopping()) {
          <div class="flex shrink-0 flex-wrap gap-2.5">
            <button
              class="btn btn-danger"
              type="button"
              [disabled]="busy() || !can('stop')"
              (click)="stop()"
            >
              {{ (runner.busy() ? 'Stopping…' : 'Stop it now') | t }}
            </button>
            <button
              class="btn"
              type="button"
              [disabled]="runner.busy()"
              (click)="stopping.set(false)"
            >
              {{ 'Keep it running' | t }}
            </button>
          </div>
        } @else {
          <button
            class="btn btn-danger shrink-0"
            type="button"
            [disabled]="busy() || !can('stop')"
            (click)="ask('stop')"
          >
            {{ 'Stop' | t }}
          </button>
        }
      </div>
      <div
        class="flex items-center justify-between gap-4 border-t border-line2 px-5 py-4 max-sm:flex-wrap"
      >
        <div class="min-w-0 flex-1">
          <div class="text-[13.5px]">{{ 'Delete the database' | t }}</div>
          <div class="mt-[3px] text-[12px] text-mute2">
            {{
              (underway()
                ? 'An operation is under way.'
                : database().backup.lastSucceededAt
                  ? 'Deletes its container and its volume, with all its data. Its backups stay.'
                  : 'Deletes its container and its volume, with all its data.'
              ) | t
            }}
          </div>
        </div>
        <button
          class="btn btn-danger shrink-0"
          type="button"
          [disabled]="busy() || deleting() || !can('delete')"
          (click)="ask('delete')"
        >
          {{ 'Delete' | t }}
        </button>
      </div>
    </div>
    @if (deleting() && can('delete')) {
      <sk-confirm-by-name
        [heading]="i18n.t('Delete {name}', { name: database().name })"
        [resourceName]="database().name"
        [fieldLabel]="i18n.t('Database name')"
        [actionLabel]="i18n.t('Delete the database')"
        [busyLabel]="i18n.t('Deleting…')"
        [keepLabel]="i18n.t('Keep the database')"
        [typeLabel]="i18n.t('This cannot be undone. Type its name to confirm:')"
        [busy]="runner.busy()"
        [blocked]="!!runner.cooldown()"
        (confirmed)="remove($event)"
        (cancelled)="deleting.set(false)"
      >
        @if (database().backup.lastSucceededAt; as at) {
          @let age = ago(at);
          <p>
            {{
              'Its data on {server} is deleted for good. Its last good backup is from {age}: what was written since is lost.'
                | t: { server: database().server.name, age: (age.t | t: age.values) }
            }}
          </p>
          @if (kept(); as text) {
            <p class="my-2">{{ text.t | t: text.values }}</p>
          }
          @if (can('backup') && !database().backup.underway) {
            <p class="my-2.5">
              <button type="button" class="btn btn-sm" [disabled]="busy()" (click)="backUp.emit()">
                {{ 'Back it up first' | t }}
              </button>
            </p>
          }
        } @else {
          <p>
            {{
              'Its data on {server} is deleted for good: Shipkeep keeps no copy of it.'
                | t: { server: database().server.name }
            }}
          </p>
          @if (can('backup') && !database().backup.underway) {
            <p class="my-2.5">
              <button type="button" class="btn btn-sm" [disabled]="busy()" (click)="backUp.emit()">
                {{ 'Back it up first' | t }}
              </button>
            </p>
          }
        }
      </sk-confirm-by-name>
    }
  `,
})
export class DatabaseDanger {
  private readonly api = inject(DatabaseApi);
  protected readonly runner = inject(MutationRunner);
  protected readonly i18n = inject(I18n);
  readonly environment = input.required<EnvironmentRef>();
  readonly database = input.required<Database>();
  /** What its state allows, and whether an operation is under way. */
  readonly actions = input.required<readonly DatabaseAction[]>();
  readonly underway = input.required<boolean>();
  /** It was asked: the page reads the database again and follows it. */
  readonly asked = output();
  /** Its records are gone already: its server had been removed. */
  readonly forgotten = output();
  /** A backup is wanted before anything is deleted. */
  readonly backUp = output();
  protected readonly ago = ago;
  /** How many good backups outlive it, once they are read. */
  protected readonly kept = signal<Text | null>(null);
  protected readonly stopping = signal(false);
  protected readonly deleting = signal(false);
  protected readonly refusal = signal<string | null>(null);
  /** The apps that keep the database from being deleted, each with its page. */
  protected readonly inUse = signal<
    readonly { readonly name: string; readonly link: readonly string[] }[] | null
  >(null);

  protected can(action: DatabaseAction): boolean {
    return this.actions().includes(action);
  }
  protected busy(): boolean {
    return this.runner.busy() || !!this.runner.cooldown();
  }

  /** Each question starts a new attempt: a refusal of the last one changed nothing. */
  protected ask(question: 'stop' | 'delete'): void {
    this.runner.reset();
    this.refusal.set(null);
    this.inUse.set(null);
    this.stopping.set(question === 'stop');
    this.deleting.set(question === 'delete');
    if (question === 'delete') void this.count();
  }

  private async count(): Promise<void> {
    const { id } = this.database();
    this.kept.set(null);
    const backups = await this.api.backups(this.environment(), id).catch(() => null);
    if (backups && id === this.database().id) this.kept.set(keptText(backups));
  }

  protected async stop(): Promise<void> {
    const { id } = this.database();
    const outcome = await this.runner.run({ stop: id }, () =>
      this.api.operate(this.environment(), id, 'stop'),
    );
    this.stopping.set(false);
    if (!outcome.ok) this.explain([]);
    this.asked.emit();
  }

  protected async remove(name: string): Promise<void> {
    const { id } = this.database();
    let users: readonly NamedApplication[] = [];
    const outcome = await this.runner.run({ delete: id, name }, async () => {
      try {
        return await this.api.remove(this.environment(), id, name);
      } catch (error: unknown) {
        if (error instanceof IdentityRequestError) users = error.problem?.applications ?? [];
        throw error;
      }
    });
    this.deleting.set(false);
    if (outcome.ok && !outcome.value) {
      this.forgotten.emit();
      return;
    }
    if (!outcome.ok) this.explain(users);
    this.asked.emit();
  }

  private explain(users: readonly NamedApplication[]): void {
    const code = this.runner.problemCode();
    if (code === 'database_in_use' && users.length) {
      const { organizationId, projectId, environmentId } = this.environment();
      this.inUse.set(
        users.map(({ id, name }) => ({
          name,
          link: [
            '/orgs',
            organizationId,
            'projects',
            projectId,
            'environments',
            environmentId,
            'applications',
            id,
          ],
        })),
      );
      this.runner.reset();
      return;
    }
    const known = refusalOf(code);
    if (!known) return;
    this.refusal.set(known);
    this.runner.reset();
  }
}
