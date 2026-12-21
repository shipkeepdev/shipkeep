import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';

import { AccessApi, type Member, type Proof } from '../access/access-api';
import { IdentityRequestError } from '../identity/identity-api';
import { ReauthForm, reauthControls } from '../access/reauth-form';
import { type TransferTargetPage, TransferTargets } from '../access/transfer-targets';
import { type BackupTarget, BackupTargetsApi } from '../integrations/backup-targets-api';
import { I18n, T } from '../ui/i18n';
import { SELECT_PARTS } from '../ui/select';
import { ScrollRegion } from '../ui/scroll-region';

import { ShellContext } from '../shell/shell-context';

import { ConfirmByName } from './confirm-by-name';

const GITHUB_APP =
  'Delete its GitHub App on GitHub too, if it has one: the App belongs to your GitHub account, and Shipkeep only erases its key.';

type DeletionStep = 'idle' | 'confirm' | 'delete' | 'cancel';

/**
 * The organization's danger zone (issue #255). An owner hands ownership to another admin under a
 * fresh password and second factor: the admin becomes an owner and the caller an admin. An owner
 * deletes the organization with its slug typed, the password and the code (ADR 0037, section 8):
 * it is erased seven days later, and until then an owner sees the date and can cancel.
 */
@Component({
  selector: 'sk-organization-danger',
  imports: [
    ConfirmByName,
    ReactiveFormsModule,
    ReauthForm,
    RouterLink,
    ScrollRegion,
    T,
    ...SELECT_PARTS,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-3.5' },
  template: `
    @if (notice(); as text) {
      <p class="alert alert-ok" role="status">{{ text | t }}</p>
    }
    <div class="overflow-hidden rounded-2xl border border-[rgb(255_92_92/35%)] bg-black">
      <div class="flex items-center justify-between gap-4 px-5 py-4 max-sm:flex-wrap">
        <div>
          <div class="text-[13.5px]">{{ 'Export this organization' | t }}</div>
          <div class="mt-[3px] text-[12px] text-mute2">
            {{
              (owner() || purgeAt()
                ? 'Its members, projects, applications, releases, deployments, servers and audit log, as JSON Lines. Never a secret value. One export an hour.'
                : 'Only an owner can export the organization.'
              ) | t
            }}
          </div>
        </div>
        @if (!exporting()) {
          <button
            class="btn"
            type="button"
            [disabled]="!owner() && !purgeAt()"
            (click)="openExport()"
          >
            {{ 'Export' | t }}
          </button>
        }
      </div>
      @if (exporting()) {
        <div class="border-t border-line2 bg-[#0a0a0b] px-5 py-4">
          <sk-reauth-form
            prefix="export-organization"
            [label]="'Export' | t"
            [form]="exportForm"
            [send]="exportOrganization"
            (done)="exported()"
          >
            <button secondary class="btn btn-sm" type="button" (click)="closeExport()">
              {{ 'Cancel' | t }}
            </button>
          </sk-reauth-form>
        </div>
      }
      <div
        class="flex items-center justify-between gap-4 border-t border-line2 px-5 py-4 max-sm:flex-wrap"
        [hidden]="!!purgeAt()"
      >
        <div>
          <div class="text-[13.5px]">{{ 'Transfer ownership' | t }}</div>
          <div class="mt-[3px] text-[12px] text-mute2">
            {{
              (owner()
                ? 'Another admin becomes an owner, and you become an admin.'
                : 'Only an owner can hand over ownership.'
              ) | t
            }}
          </div>
        </div>
        @if (!open() && !purgeAt()) {
          <button
            class="btn btn-danger"
            type="button"
            [disabled]="!owner()"
            (click)="open.set(true)"
          >
            {{ 'Transfer' | t }}
          </button>
        }
      </div>
      @if (open()) {
        <div class="border-t border-line2 bg-[#0a0a0b] px-5 py-4">
          @if (failed()) {
            <div class="alert mb-3" role="alert">
              {{ 'The members could not be read. Try again.' | t }}
            </div>
            <button class="btn btn-sm" type="button" (click)="close()">{{ 'Cancel' | t }}</button>
          } @else if (admins() === null) {
            <p class="text-[13px] text-mute2">{{ 'Loading…' | t }}</p>
          } @else if (admins()?.length === 0) {
            <p class="mb-3 text-[13px] text-fg3">
              {{
                (more()
                  ? 'No active admin among the members read so far.'
                  : 'Ownership goes to an admin. Make a member an admin first.'
                ) | t
              }}
            </p>
            <div class="flex flex-wrap gap-2.5">
              @if (more(); as cursor) {
                <button class="btn btn-sm" type="button" (click)="load(cursor)">
                  {{ 'Read more members' | t }}
                </button>
              }
              <a class="btn btn-sm" [routerLink]="['/orgs', organizationId(), 'members']">{{
                'Members & access' | t
              }}</a>
              <button class="btn btn-sm" type="button" (click)="close()">
                {{ 'Cancel' | t }}
              </button>
            </div>
          } @else {
            <sk-reauth-form
              prefix="transfer-ownership"
              [label]="'Transfer ownership' | t"
              [form]="form"
              [send]="transfer"
              (done)="transferred()"
            >
              <div class="flex max-w-[320px] flex-col gap-1.5">
                <label for="transfer-ownership-target" class="text-[12px] text-fg3">{{
                  'New owner' | t
                }}</label>
                <sk-select id="transfer-ownership-target" [formControl]="form.controls.target">
                  @for (admin of admins(); track admin.id) {
                    <sk-option
                      [value]="admin.id"
                      [label]="
                        admin.displayName ? admin.displayName + ' · ' + admin.email : admin.email
                      "
                    />
                  }
                </sk-select>
                @if (more(); as cursor) {
                  <button class="btn btn-sm self-start" type="button" (click)="load(cursor)">
                    {{ 'Read more members' | t }}
                  </button>
                }
              </div>
              <p class="text-[12px] text-mute2">
                {{
                  'You keep administering the organization. Your session is renewed, and theirs ends: they sign in again as an owner.'
                    | t
                }}
              </p>
              <button secondary class="btn btn-sm" type="button" (click)="close()">
                {{ 'Cancel' | t }}
              </button>
            </sk-reauth-form>
          }
        </div>
      }
      @if (purgeAt(); as purge) {
        <div class="border-t border-line2 px-5 py-4" role="status">
          <div class="text-[13.5px] text-rose">{{ 'This organization is being deleted' | t }}</div>
          <div class="mt-[3px] text-[12px] text-mute2">
            {{
              'It will be erased on {date}. Until then, an owner can cancel the deletion.'
                | t: { date: i18n.date(purge) }
            }}
          </div>
          <p class="mt-2 text-[12px] text-mute2">{{ githubApp | t }}</p>
          @if (deletionStep() !== 'cancel') {
            <button class="btn mt-3" type="button" (click)="openDeletion('cancel')">
              {{ 'Cancel the deletion' | t }}
            </button>
          } @else {
            <div class="mt-3">
              <sk-reauth-form
                prefix="cancel-deletion"
                [label]="'Cancel the deletion' | t"
                [form]="cancelForm"
                [send]="cancelDeletion"
                (done)="deletionCancelled()"
              >
                <button secondary class="btn btn-sm" type="button" (click)="closeDeletion()">
                  {{ 'Close' | t }}
                </button>
              </sk-reauth-form>
            </div>
          }
        </div>
      } @else {
        <div
          class="flex items-center justify-between gap-4 border-t border-line2 px-5 py-4 max-sm:flex-wrap"
        >
          <div>
            <div class="text-[13.5px]">{{ 'Delete the organization' | t }}</div>
            <div class="mt-[3px] text-[12px] text-mute2">
              {{
                (owner()
                  ? 'It is erased seven days after you ask; until then, an owner can cancel. Remove its servers first: their applications keep running.'
                  : 'Only an owner can delete the organization.'
                ) | t
              }}
            </div>
          </div>
          @if (deletionStep() === 'idle') {
            <button
              class="btn btn-danger"
              type="button"
              [disabled]="!owner()"
              (click)="openDeletion('confirm')"
            >
              {{ 'Delete' | t }}
            </button>
          }
        </div>
        @if (deletionStep() === 'confirm') {
          <div class="border-t border-line2 bg-[#0a0a0b] px-5 py-4">
            <sk-confirm-by-name
              [heading]="i18n.t('Delete this organization?')"
              [resourceName]="slug()"
              [fieldLabel]="i18n.t('The organization’s slug')"
              [actionLabel]="i18n.t('Continue')"
              [busyLabel]="i18n.t('Working…')"
              [typeLabel]="i18n.t('Type its slug to confirm:')"
              [blocked]="storages() === null"
              (confirmed)="deletionConfirmed($event)"
              (cancelled)="closeDeletion()"
            >
              @let kept = storages();
              <p class="mb-2">
                {{
                  'Its projects, applications, secrets, images, logs, metrics and audit log are erased with it.'
                    | t
                }}
              </p>
              @if (kept === null) {
                <p class="mb-2" role="status">{{ 'Reading its backup storages…' | t }}</p>
              } @else if (kept === 'unread') {
                <p class="mb-2 text-amber" role="alert">
                  {{
                    'Its backup storages could not be read. If it has one, the backups stay in its bucket, and once the organization is erased, only its recovery key opens them.'
                      | t
                  }}
                </p>
              } @else if (kept.length) {
                <p>
                  {{
                    'Its backups stay in the buckets of these storages. Once the organization is erased, only the recovery key of each storage opens them:'
                      | t
                  }}
                </p>
                <div
                  class="my-2.5 max-h-[200px] overflow-y-auto rounded-xl border border-line px-3.5 py-3 text-[12.5px]"
                  [skScrollRegion]="'Backup storages' | t"
                >
                  <ul class="m-0 flex list-none flex-col gap-1.5 p-0">
                    @for (storage of kept; track storage.id) {
                      <li class="wrap-anywhere text-fg2">
                        {{ storage.name }} ·
                        <span class="font-mono text-[12px]">{{ storage.bucket }}</span>
                      </li>
                    }
                  </ul>
                </div>
                <p class="mb-2 text-amber">
                  {{
                    'Each key was shown once, when its storage was added. Without it, these backups are lost for good.'
                      | t
                  }}
                </p>
              }
            </sk-confirm-by-name>
          </div>
        }
        @if (deletionStep() === 'delete') {
          <div class="border-t border-line2 bg-[#0a0a0b] px-5 py-4">
            @if (servers(); as count) {
              <div class="alert mb-3" role="alert">
                {{
                  (count === 1
                    ? 'Remove its server first: its applications keep running on it.'
                    : 'Remove its {n} servers first: their applications keep running on them.'
                  ) | t: { n: count }
                }}
              </div>
              <div class="flex flex-wrap gap-2.5">
                <a class="btn btn-sm" [routerLink]="['/orgs', organizationId(), 'servers']">{{
                  'Servers' | t
                }}</a>
                <button class="btn btn-sm" type="button" (click)="closeDeletion()">
                  {{ 'Close' | t }}
                </button>
              </div>
            } @else {
              <sk-reauth-form
                prefix="delete-organization"
                [label]="'Delete the organization' | t"
                [form]="deleteForm"
                [send]="deleteOrganization"
                (done)="deletionRequested()"
              >
                <p class="text-[12px] text-mute2">{{ githubApp | t }}</p>
                <button secondary class="btn btn-sm" type="button" (click)="closeDeletion()">
                  {{ 'Keep it' | t }}
                </button>
              </sk-reauth-form>
            }
          </div>
        }
      }
    </div>
  `,
})
export class OrganizationDanger {
  protected readonly githubApp = GITHUB_APP;
  protected readonly i18n = inject(I18n);
  private readonly targets = inject(TransferTargets);
  private readonly api = inject(AccessApi);
  private readonly backupTargets = inject(BackupTargetsApi);
  private readonly shell = inject(ShellContext);
  readonly organizationId = input.required<string>();
  protected readonly owner = computed(() => this.shell.role() === 'owner');
  protected readonly open = signal(false);
  protected readonly notice = signal<string | null>(null);
  /** Null while loading. */
  protected readonly admins = signal<readonly Member[] | null>(null);
  protected readonly failed = signal(false);
  /** Where the member search continues; null once every member was read. */
  protected readonly more = signal<string | null>(null);
  protected readonly form = new FormGroup({
    target: new FormControl('', {
      nonNullable: true,
      validators: [(control) => Validators.required(control)],
    }),
    ...reauthControls(),
  });
  /** When the organization is purged, while it is being deleted; null otherwise. */
  protected readonly purgeAt = signal<string | null>(null);
  protected readonly deletionStep = signal<DeletionStep>('idle');
  /** The servers still enrolled, when the server refused the deletion for them. */
  protected readonly servers = signal<number | null>(null);
  /** Where its backups are, which outlive it; null until that is known. */
  protected readonly storages = signal<readonly BackupTarget[] | 'unread' | null>(null);
  protected readonly deleteForm = new FormGroup(reauthControls());
  protected readonly cancelForm = new FormGroup(reauthControls());
  protected readonly exporting = signal(false);
  protected readonly exportForm = new FormGroup(reauthControls());
  private readonly document = inject(DOCUMENT);
  protected readonly slug = computed(() => this.shell.organization()?.slug ?? '');
  #typed = '';
  #revision = 0;

  constructor() {
    effect(() => {
      const organizationId = this.organizationId();
      untracked(() => {
        this.close();
        this.closeDeletion();
        this.closeExport();
        this.notice.set(null);
        this.purgeAt.set(null);
        void this.readDeletion(organizationId);
      });
    });
    effect(() => {
      if (this.open()) void this.load();
    });
  }

  protected openExport(): void {
    this.notice.set(null);
    this.exportForm.reset();
    this.exporting.set(true);
  }

  protected closeExport(): void {
    // A cancelled password or code must not wait in the form for the next opening.
    this.exportForm.reset();
    this.exporting.set(false);
  }

  protected readonly exportOrganization = async (proof: Proof): Promise<void> => {
    const text = await this.api.exportOrganization(this.organizationId(), proof);
    const url = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson' }));
    const link = this.document.createElement('a');
    link.href = url;
    link.download = `shipkeep-${this.slug() || this.organizationId()}-${new Date().toISOString().slice(0, 10)}.jsonl`;
    link.click();
    URL.revokeObjectURL(url);
  };

  protected exported(): void {
    this.closeExport();
    this.notice.set('The organization is downloaded.');
  }

  /** Only owners read an organization being deleted: a refusal leaves it as not deleting. */
  private async readDeletion(organizationId: string): Promise<void> {
    try {
      const state = await this.api.organizationDeletion(organizationId);
      if (organizationId === this.organizationId()) this.purgeAt.set(state.purgeAt);
    } catch {
      // The rows stay as for an organization that is not being deleted.
    }
  }

  protected openDeletion(step: DeletionStep): void {
    this.closeDeletion();
    this.notice.set(null);
    this.deletionStep.set(step);
    if (step === 'confirm') void this.readStorages();
  }

  /** The erasure takes the keys that open its backups: each storage is named first (ADR 0038). */
  private async readStorages(): Promise<void> {
    const organizationId = this.organizationId();
    this.storages.set(null);
    const found = await this.backupTargets.targets(organizationId).catch(() => 'unread' as const);
    if (organizationId === this.organizationId()) this.storages.set(found);
  }

  protected closeDeletion(): void {
    // A cancelled password or code must not wait in the form for the next opening.
    for (const form of [this.deleteForm, this.cancelForm]) form.reset();
    this.#typed = '';
    this.servers.set(null);
    this.deletionStep.set('idle');
  }

  protected deletionConfirmed(typed: string): void {
    this.#typed = typed;
    this.deletionStep.set('delete');
  }

  protected readonly deleteOrganization = async (proof: Proof): Promise<void> => {
    try {
      this.purgeAt.set(
        await this.api.deleteOrganization(this.organizationId(), this.#typed, proof),
      );
    } catch (error: unknown) {
      const servers =
        error instanceof IdentityRequestError && error.problem?.code === 'organization_has_servers'
          ? error.problem.servers
          : undefined;
      if (servers === undefined) throw error;
      this.servers.set(servers);
    }
  };

  protected deletionRequested(): void {
    if (this.servers()) return;
    this.closeDeletion();
    this.notice.set('The organization will be erased in seven days. Until then, you can cancel.');
  }

  protected readonly cancelDeletion = (proof: Proof): Promise<void> =>
    this.api.cancelOrganizationDeletion(this.organizationId(), proof);

  protected deletionCancelled(): void {
    this.closeDeletion();
    this.purgeAt.set(null);
    this.notice.set('The deletion is cancelled.');
    void this.shell.refresh();
  }

  protected readonly transfer = (proof: Proof, key: string): Promise<void> =>
    this.api.transferOwnership(this.organizationId(), this.form.controls.target.value, proof, key);

  protected close(): void {
    this.#revision++;
    // A cancelled password or code must not wait in the form for the next opening.
    this.form.controls.password.reset('');
    this.form.controls.code.reset('');
    this.open.set(false);
    this.admins.set(null);
    this.more.set(null);
    this.form.controls.target.setValue('');
    this.failed.set(false);
  }

  protected transferred(): void {
    this.close();
    this.notice.set('Ownership transferred. You are now an admin.');
    void this.shell.refresh();
  }

  /** Reads members from `cursor` on; a later page adds to the admins found so far. */
  protected async load(cursor: string | null = null): Promise<void> {
    const revision = ++this.#revision;
    this.failed.set(false);
    let page: TransferTargetPage;
    try {
      page = await this.targets.find(this.organizationId(), cursor);
    } catch {
      if (revision === this.#revision) this.failed.set(true);
      return;
    }
    if (revision !== this.#revision) return;
    const found = [...(cursor ? (this.admins() ?? []) : []), ...page.targets];
    this.admins.set(found);
    this.more.set(page.next);
    if (!this.form.controls.target.value) this.form.controls.target.setValue(found.at(0)?.id ?? '');
  }
}
