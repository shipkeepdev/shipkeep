import { NgTemplateOutlet } from '@angular/common';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  signal,
  untracked,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import {
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  type ValidatorFn,
  Validators,
} from '@angular/forms';

import { GREEN, shortDate } from '../dashboard/format';
import { IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { type BrandName } from '../shell/brands';
import { Icon } from '../shell/icon';
import { Brand } from '../ui/brand';
import { T } from '../ui/i18n';
import { Reveal } from '../ui/reveal';
import { ConfirmByName } from '../workspace/confirm-by-name';
import { recoverOnEdit } from '../workspace/form-recovery';
import { required } from '../workspace/validators';

import { type BackupTarget, BackupTargetsApi } from './backup-targets-api';
import { RecoveryKey } from './recovery-key';
import { RecoveryKeys } from './recovery-keys';

/** What the server refuses, said in words that tell the administrator what to do. */
const REFUSALS: Readonly<Record<string, string>> = {
  invalid_backup_endpoint:
    'The endpoint is an https:// address without credentials, such as https://s3.fr-par.scw.cloud.',
  invalid_backup_region: 'This is not a region. Write it as the provider does, like fr-par.',
  invalid_backup_bucket: 'A bucket name has 3 to 63 lowercase letters, digits, dots or hyphens.',
  invalid_backup_prefix:
    'The folder is empty or a path such as shipkeep/, of letters, digits, dots, dashes and underscores. No part of it starts with a dot.',
  invalid_backup_target_name: 'Use 1 to 64 visible characters for the name.',
  invalid_backup_access_key: 'This is not an access key ID. Copy it again from your provider.',
  invalid_backup_secret_key: 'This is not a secret key. Copy it again, without spaces.',
  incomplete_backup_credentials: 'Give the access key ID and the secret key together.',
  backup_target_address_refused:
    'This endpoint is not at a public address. For a storage on a private network, the operator of this installation must open it first.',
  backup_target_unreachable:
    'The storage does not answer at this endpoint. Check its name, its port and its network.',
  backup_target_certificate_refused:
    'The certificate of the storage is not trusted, has expired or is for another name.',
  backup_target_redirected:
    'The storage answers with a redirection. Check the endpoint and the region.',
  backup_target_credentials_refused:
    'The storage refused this key. Check the key ID, the secret key and the region.',
  backup_target_bucket_not_found:
    'The storage has no bucket with this name. Check the bucket and the region.',
  backup_target_multipart_refused:
    'This storage does not accept uploads in several parts, which every backup needs.',
  backup_target_write_refused:
    'This key may not write in this folder of the bucket. Allow it s3:PutObject there.',
  backup_target_list_refused:
    'This key may not list the uploads it started in this folder of the bucket. Allow it s3:ListMultipartUploadParts there, and s3:ListBucketMultipartUploads on the bucket.',
  backup_target_abort_refused:
    'This key may not give up an upload it started in this folder of the bucket. Allow it s3:AbortMultipartUpload there.',
  backup_target_read_refused:
    'This key may not read what it wrote in this folder of the bucket. Allow it s3:GetObject there.',
  backup_target_delete_refused:
    'This key may not delete what it wrote in this folder of the bucket. Allow it s3:DeleteObject there, or let the bucket remove old backups.',
  backup_target_content_changed: 'The storage did not give back what was written to it.',
  backup_target_storage_failed: 'The storage answered with an error. Try again in a moment.',
  backup_target_test_running: 'Another storage is being tested. Try again in a moment.',
  backup_target_name_taken: 'Another storage has this name. Choose another one.',
  backup_target_limit_reached: 'This organization already has 20 storages. Delete one first.',
  backup_target_is_default: 'This is the default storage. Make another one the default first.',
  backup_target_in_use:
    'A backup is written there, or restored from there. Delete the storage again once that has ended.',
  backup_target_scheduled:
    'Databases are backed up there on a schedule. Remove their schedules, or add another storage and make it the default, first.',
  backup_target_changed: 'This storage changed in the meantime. The list is up to date: try again.',
};
/** The answer was lost: the storage may exist, and nobody has its recovery key. */
const LOST =
  'The answer was lost. If the storage is in the list now, delete it and add it again: its recovery key is shown only when it is added.';

/** Providers whose mark the app has, by the end of their endpoints' host. */
const PROVIDERS: readonly (readonly [string, BrandName])[] = [
  ['scw.cloud', 'scaleway'],
  ['backblazeb2.com', 'backblaze'],
  ['digitaloceanspaces.com', 'digitalocean'],
  ['your-objectstorage.com', 'hetzner'],
  ['vultrobjects.com', 'vultr'],
  ['supabase.co', 'supabase'],
  ['googleapis.com', 'google'],
];

interface Loaded {
  readonly organizationId: string;
  /** The server hides the list from who does not administer the organization. */
  readonly denied: boolean;
  readonly items: readonly BackupTarget[];
}
type Opened = { readonly id: string; readonly mode: 'details' | 'edit' | 'remove' };

/**
 * 16 Integrations, S3 storage (ADR 0038, section 6): the buckets an organization's backups go to.
 * Each is tested when it is saved, and its recovery key is shown once, when it is added.
 */
@Component({
  selector: 'sk-backup-targets',
  imports: [
    Reveal,
    Brand,
    ConfirmByName,
    Icon,
    NgTemplateOutlet,
    ReactiveFormsModule,
    RecoveryKey,
    T,
  ],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-4' },
  templateUrl: './backup-targets.html',
})
export class BackupTargets {
  private readonly api = inject(BackupTargetsApi);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly keys = inject(RecoveryKeys);
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  protected readonly green = GREEN;
  protected readonly date = shortDate;
  /** The mockup's four columns, then the button that opens a row. On a phone a row is a stack. */
  protected readonly columns =
    'sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1.3fr)_minmax(0,0.8fr)_minmax(0,0.8fr)_84px]' as const;
  #revision = 0;
  private readonly loaded = signal<Loaded | null>(null);
  protected readonly status = signal<'loading' | 'ready' | 'failed'>('loading');
  /** Only what was loaded for the organization on screen, never the previous one's. */
  private readonly current = computed(() => {
    const loaded = this.loaded();
    return loaded?.organizationId === this.organizationId() ? loaded : null;
  });
  protected readonly rows = computed(() => this.current()?.items ?? []);
  protected readonly denied = computed(() => this.current()?.denied ?? false);
  protected readonly usable = computed(() => this.status() === 'ready' && !!this.current());
  protected readonly opened = signal<Opened | null>(null);
  protected readonly adding = signal(false);
  /**
   * The storage just added, with its recovery key, until it is said saved: one at a time. Not before
   * the server said that this account manages these storages, or could not be asked.
   */
  protected readonly unsaved = computed(() =>
    this.current() || this.status() === 'failed'
      ? this.keys.of(this.organizationId()).slice(0, 1)
      : [],
  );
  private readonly refusal = signal<string | null>(null);
  protected readonly problem = computed(() => this.refusal() ?? this.runner.problem());
  protected readonly busy = computed(() => this.runner.busy() || !!this.runner.cooldown());
  protected readonly form = new FormGroup({
    name: text([required, Validators.maxLength(64)]),
    endpoint: text([required, Validators.maxLength(512)]),
    region: text([required, Validators.maxLength(32)]),
    bucket: text([required, Validators.maxLength(63)]),
    prefix: text([Validators.maxLength(255)]),
    accessKeyId: text([Validators.maxLength(128)]),
    secretAccessKey: text([Validators.maxLength(512)]),
    bucketRetention: new FormControl(false, { nonNullable: true }),
    hostStyle: new FormControl(false, { nonNullable: true }),
  });

  private readonly typed = toSignal(this.form.valueChanges);
  /** A new storage needs its key; an existing one keeps the key it has. */
  protected readonly hasKey = computed(() => {
    const value = this.typed();
    return !!value?.accessKeyId?.trim() && !!value.secretAccessKey?.trim();
  });

  constructor() {
    recoverOnEdit(this.form, this.runner);
    effect(() => {
      this.organizationId();
      untracked(() => {
        // What is under way belongs to the previous one: it goes on, and writes nothing here.
        this.close();
        this.refusal.set(null);
        this.runner.reset();
        void this.refresh();
      });
    });
  }

  protected logo(target: BackupTarget): BrandName | undefined {
    const { hostname } = new URL(target.endpoint);
    return PROVIDERS.find(([host]) => hostname === host || hostname.endsWith(`.${host}`))?.[1];
  }
  /** The place in one line, as the mockup writes it: without the scheme, always https. */
  protected place(target: BackupTarget): string {
    return `${target.endpoint.replace(/^https:\/\//, '')}/${target.bucket}`;
  }

  /** Both ends of a public key of 1,959 characters: enough to tell it from another. */
  protected ends(key: string): string {
    return `${key.slice(0, 30)}…${key.slice(-30)}`;
  }

  protected add(): void {
    this.again();
    this.opened.set(null);
    this.form.reset({ prefix: 'shipkeep/' });
    this.adding.set(true);
    this.focus('#backup-target-name');
  }
  protected toggle(target: BackupTarget): void {
    const open = this.opened()?.id === target.id;
    this.show(open ? null : { id: target.id, mode: 'details' });
  }
  protected show(opened: Opened | null): void {
    this.again();
    this.adding.set(false);
    this.form.reset();
    this.opened.set(opened);
  }
  protected edit(target: BackupTarget): void {
    this.show({ id: target.id, mode: 'edit' });
    this.form.reset({
      // The place never changes: its values only keep the form valid.
      endpoint: target.endpoint,
      region: target.region,
      bucket: target.bucket,
      name: target.name,
      bucketRetention: target.retention === 'bucket',
    });
    this.focus('#backup-target-name');
  }
  protected details(target: BackupTarget): void {
    this.show({ id: target.id, mode: 'details' });
    this.focus('button[aria-expanded="true"]');
  }
  protected cancel(): void {
    this.close();
    this.focus('#backup-target-add');
  }
  protected keySaved(target: BackupTarget): void {
    this.keys.forget(target.id);
    // The next one takes the focus itself.
    if (!this.unsaved().length) this.focus('#backup-target-add');
  }
  /** The secret key does not stay in a closed form. */
  protected close(): void {
    this.adding.set(false);
    this.opened.set(null);
    this.form.reset();
  }

  protected async create(): Promise<void> {
    const value = this.form.getRawValue();
    const { name, region, bucket, prefix, accessKeyId, secretAccessKey } = value;
    const endpoint = withScheme(value.endpoint);
    const organizationId = this.organizationId();
    const receive = this.keys.receiver(organizationId);
    // The secret key never enters the retry fingerprint.
    const done = await this.run({ add: name, endpoint, bucket, prefix }, async () => {
      try {
        const created = await this.api.create(organizationId, {
          name,
          endpoint,
          region: region.trim(),
          bucket: bucket.trim(),
          prefix: prefix.trim(),
          pathStyle: !value.hostStyle,
          retention: value.bucketRetention ? 'bucket' : 'shipkeep',
          accessKeyId: accessKeyId.trim(),
          secretAccessKey: secretAccessKey.trim(),
        });
        // At once, whatever is on screen by now: nobody gives this key again.
        receive(created);
      } catch (error: unknown) {
        if (error instanceof IdentityRequestError && !error.problem)
          this.refuse(organizationId, LOST);
        throw error;
      }
    });
    if (done) this.close();
    await this.refresh();
  }

  protected async save(target: BackupTarget): Promise<void> {
    const value = this.form.getRawValue();
    const accessKeyId = value.accessKeyId.trim();
    const secretAccessKey = value.secretAccessKey.trim();
    const organizationId = this.organizationId();
    const done = await this.run({ change: target.id, name: value.name, accessKeyId }, () =>
      this.api.update(organizationId, target.id, {
        name: value.name,
        retention: value.bucketRetention ? 'bucket' : 'shipkeep',
        ...(accessKeyId ? { accessKeyId } : {}),
        ...(secretAccessKey ? { secretAccessKey } : {}),
      }),
    );
    await this.refresh();
    if (done && organizationId === this.organizationId()) this.details(target);
  }

  protected async makeDefault(target: BackupTarget): Promise<void> {
    await this.run({ default: target.id }, () =>
      this.api.makeDefault(this.organizationId(), target.id),
    );
    await this.refresh();
  }

  protected async remove(target: BackupTarget, name: string): Promise<void> {
    const done = await this.run({ remove: target.id }, async () => {
      await this.api.remove(this.organizationId(), target.id, name);
      // Its key opens nothing Shipkeep will ever write.
      this.keys.forget(target.id);
    });
    if (done) this.close();
    await this.refresh();
    if (done) this.focus('#backup-target-add');
  }

  /** A step that replaces its own button takes the focus along, not back to the page's start. */
  private focus(selector: string): void {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
  }

  /** A new attempt starts over: a refusal of the previous one must not block it. */
  private again(): void {
    this.refusal.set(null);
    if (this.runner.restartRequired()) this.runner.reset();
  }

  /** Says why, unless another organization is on screen by now. */
  private refuse(organizationId: string, why: string): void {
    if (organizationId === this.organizationId()) this.refusal.set(why);
  }

  /** Runs a change and keeps the server's reason when it has one this screen can explain. */
  private async run(fingerprint: unknown, change: () => Promise<unknown>): Promise<boolean> {
    const organizationId = this.organizationId();
    this.again();
    const outcome = await this.runner.run(fingerprint, async () => {
      try {
        await change();
      } catch (error: unknown) {
        const code = error instanceof IdentityRequestError ? error.problem?.code : undefined;
        if (code && REFUSALS[code]) this.refuse(organizationId, REFUSALS[code]);
        throw error;
      }
    });
    return outcome.ok;
  }

  /** Reads the list; an answer that arrives late, for another organization, changes nothing. */
  protected async refresh(): Promise<void> {
    const organizationId = this.organizationId();
    const revision = ++this.#revision;
    this.status.set('loading');
    let loaded: Loaded;
    try {
      const items = await this.api.targets(organizationId);
      loaded = { organizationId, denied: false, items };
    } catch (error: unknown) {
      if (revision !== this.#revision) return;
      // The list answers 404 to who does not administer the organization: that is not a failure.
      if (!(error instanceof IdentityRequestError) || ![403, 404].includes(error.status)) {
        this.status.set('failed');
        return;
      }
      loaded = { organizationId, denied: true, items: [] };
    }
    if (revision !== this.#revision) return;
    this.loaded.set(loaded);
    this.status.set('ready');
  }
}

function text(validators: ValidatorFn[]): FormControl<string> {
  return new FormControl('', { nonNullable: true, validators });
}

/** `s3.example.com`, as providers print it, is the https address of that host. */
function withScheme(endpoint: string): string {
  const typed = endpoint.trim();
  return typed.includes('://') ? typed : `https://${typed}`;
}
