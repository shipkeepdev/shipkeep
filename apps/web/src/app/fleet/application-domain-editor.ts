import { DOCUMENT } from '@angular/common';
import {
  type AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  type ElementRef,
  inject,
  input,
  linkedSignal,
  type OnDestroy,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';

import { IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { PRIVATE_CLIPBOARD } from '../identity/private-clipboard';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';
import { recoverOnEdit } from '../workspace/form-recovery';

import {
  applicationDomainRefusal,
  readApplicationDomain,
  recordFinding,
  wildcardRecords,
} from './application-domain';
import { type DomainRecordCheck, FleetApi, type FleetNode } from './fleet-api';
import { SuggestedAddressesNote } from './suggested-addresses';

/**
 * The domain under which a server gives its applications an address (ADR 0039, section 3): the one
 * DNS record to create, checked before the domain is saved. `node.manage` only.
 */
@Component({
  selector: 'sk-application-domain-editor',
  imports: [Icon, ReactiveFormsModule, SuggestedAddressesNote, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown.escape)': 'cancel()' },
  template: `
    <section aria-labelledby="domain-title" class="card flex max-w-[640px] flex-col gap-4 p-5">
      <div>
        <h2 id="domain-title" class="text-[15px] font-medium">
          {{ 'Domain for the applications of {name}' | t: { name: node().name } }}
        </h2>
        <p id="domain-help" class="mt-1.5 text-[13px] leading-[1.55] text-fg3">
          {{
            'Create one DNS record, once. Each application of this server that asks for an address then gets one in HTTPS, such as web.apps.example.com.'
              | t
          }}
        </p>
      </div>
      <form (submit)="$event.preventDefault(); save()" class="flex flex-col gap-4" novalidate>
        <div class="flex flex-col gap-1.5">
          <label for="application-domain" class="text-[12px] text-fg3">{{ 'Domain' | t }}</label>
          <input
            #field
            id="application-domain"
            class="input font-mono text-[13px]"
            placeholder="apps.example.com"
            [formControl]="text"
            [attr.aria-invalid]="message() ? 'true' : null"
            aria-describedby="domain-help domain-error"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            maxlength="253"
          />
          <p id="domain-error" class="field-error" role="alert">
            @if (message(); as m) {
              {{ m | t }}
            }
          </p>
        </div>

        @if (!current().publicAddresses.length) {
          <div class="note note-warn flex-col gap-2">
            <span>{{
              'This server has no public address yet, and the record needs one.' | t
            }}</span>
            <sk-suggested-addresses
              [organizationId]="organizationId()"
              [nodeId]="node().id"
              [disabled]="runner.busy() || !!runner.cooldown()"
              (chosen)="declare($event)"
            />
          </div>
        } @else if (domain(); as name) {
          <div>
            <div class="flex flex-wrap items-baseline justify-between gap-x-3">
              <h3 class="text-[12.5px] font-medium">
                {{ 'The record to create where this domain is managed' | t }}
              </h3>
              <p class="text-[12px] text-mute2" role="status">{{ copied() ?? '' | t }}</p>
            </div>
            <ul class="m-0 mt-2 flex list-none flex-col gap-2 p-0">
              @for (record of records(); track record.value) {
                <li
                  class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-[10px] border border-line bg-black px-3.5 py-3 text-[12.5px] sm:grid-cols-[auto_minmax(0,1.4fr)_minmax(0,1fr)]"
                >
                  <div>
                    <div class="text-[11px] text-mute2">{{ 'Type' | t }}</div>
                    <div class="mt-0.5 flex min-h-[27px] items-center font-mono">
                      {{ record.type }}
                    </div>
                  </div>
                  <div>
                    <div class="text-[11px] text-mute2">{{ 'Name' | t }}</div>
                    <div class="mt-0.5 flex items-center gap-1.5">
                      <span class="min-w-0 font-mono break-all">{{ record.name }}</span>
                      <button
                        type="button"
                        class="btn btn-xs shrink-0"
                        [attr.aria-label]="'Copy {value}' | t: { value: record.name }"
                        (click)="copy(record.name)"
                      >
                        <sk-icon name="copy" />
                      </button>
                    </div>
                  </div>
                  <div class="max-sm:col-start-2">
                    <div class="text-[11px] text-mute2">{{ 'Value' | t }}</div>
                    <div class="mt-0.5 flex items-center gap-1.5">
                      <span class="min-w-0 font-mono break-all">{{ record.value }}</span>
                      <button
                        type="button"
                        class="btn btn-xs shrink-0"
                        [attr.aria-label]="'Copy {value}' | t: { value: record.value }"
                        (click)="copy(record.value)"
                      >
                        <sk-icon name="copy" />
                      </button>
                    </div>
                  </div>
                </li>
              }
            </ul>
          </div>
        }

        @if (finding(); as found) {
          <div
            class="note items-start"
            [class.note-warn]="!serving()"
            role="status"
            aria-live="polite"
          >
            <sk-icon
              [name]="serving() ? 'check' : 'alert-triangle'"
              [class]="serving() ? 'text-green' : 'text-amber'"
            />
            <span class="min-w-0 break-words">{{ found.t | t: found.values }}</span>
          </div>
        }
        <p class="text-[12px] leading-[1.55] text-mute2">
          {{
            'Each address gets its own certificate, and certificates are public: anyone can read the names of the applications in them.'
              | t
          }}
          @if (current().applicationDomain) {
            {{ 'Applications already deployed change address at their next deployment.' | t }}
          }
        </p>
        @if (!message() && runner.problem(); as problem) {
          <div class="alert" role="alert">{{ problem | t }}</div>
        }
        <div class="flex flex-wrap items-center gap-2.5">
          <button
            class="btn btn-primary"
            type="submit"
            [disabled]="runner.busy() || !!runner.cooldown() || !changed()"
          >
            {{
              (step() === 'saving'
                ? 'Saving…'
                : step() === 'checking'
                  ? 'Checking the record…'
                  : unconfirmed()
                    ? 'Save it anyway'
                    : 'Check and save'
              ) | t
            }}
          </button>
          <button
            class="btn"
            type="button"
            [disabled]="runner.busy() || !!runner.cooldown()"
            (click)="look()"
          >
            {{ 'Check the record' | t }}
          </button>
          <button class="btn" type="button" [disabled]="runner.busy()" (click)="cancel()">
            {{ 'Cancel' | t }}
          </button>
          @if (current().applicationDomain) {
            <button
              class="btn btn-danger sm:ml-auto"
              type="button"
              [disabled]="runner.busy() || !!runner.cooldown()"
              (click)="remove()"
            >
              {{ (removing() ? 'Confirm the removal' : 'Remove the domain') | t }}
            </button>
          }
        </div>
        @if (removing()) {
          <p class="-mt-1 text-[12.5px] leading-normal text-amber" role="status">
            {{
              'Without it, an application that asks for an address gets a test one in plain HTTP at its next deployment.'
                | t
            }}
          </p>
        }
      </form>
    </section>
  `,
})
export class ApplicationDomainEditor implements AfterViewInit, OnDestroy {
  private readonly api = inject(FleetApi);
  private readonly clipboard = inject(PRIVATE_CLIPBOARD);
  private readonly field = viewChild.required<ElementRef<HTMLInputElement>>('field');
  /** Where focus goes back to: the button that opened this. */
  private readonly opener = inject(DOCUMENT).activeElement;
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  readonly node = input.required<FleetNode>();
  readonly saved = output<FleetNode>();
  /** Its public address was declared from here: the form stays open. */
  readonly declared = output<FleetNode>();
  readonly cancelled = output();
  readonly saving = output<boolean>();

  protected readonly current = linkedSignal(() => this.node());
  protected readonly text = new FormControl('', { nonNullable: true });
  private readonly typed = toSignal(this.text.valueChanges, { initialValue: '' });
  protected readonly domain = computed(() => readApplicationDomain(this.typed()));
  protected readonly records = computed(() =>
    wildcardRecords(this.domain() ?? '', this.current().publicAddresses),
  );
  /** Something else than the domain there is. What is no domain counts: saving it says why. */
  protected readonly changed = computed(
    () =>
      !!this.typed().trim() &&
      (!this.domain() || this.domain() !== this.current().applicationDomain),
  );
  protected readonly message = signal<string | null>(null);
  protected readonly copied = signal<string | null>(null);
  protected readonly step = signal<'checking' | 'saving' | null>(null);
  protected readonly removing = signal(false);
  /** The last check, and the domain it was about. */
  private readonly check = signal<{
    readonly domain: string;
    readonly result: DomainRecordCheck;
  } | null>(null);
  private readonly checked = computed(() => {
    const check = this.check();
    return check && check.domain === this.domain() ? check.result : null;
  });
  protected readonly serving = computed(() => this.checked()?.match === 'serving');
  protected readonly unconfirmed = computed(() => !!this.checked() && !this.serving());
  protected readonly finding = computed(() => {
    const checked = this.checked();
    return checked && recordFinding(checked);
  });

  constructor() {
    recoverOnEdit(this.text, this.runner);
    this.text.valueChanges.pipe(takeUntilDestroyed()).subscribe(() => {
      this.message.set(null);
      this.copied.set(null);
      this.removing.set(false);
    });
    effect(() => {
      this.saving.emit(this.runner.busy());
    });
  }

  ngAfterViewInit(): void {
    this.field().nativeElement.focus();
  }

  ngOnDestroy(): void {
    if (this.opener instanceof HTMLElement && this.opener.isConnected) this.opener.focus();
  }

  /** Looks the record up; saving does it first too, and a record that differs asks to confirm. */
  protected async look(): Promise<boolean> {
    const domain = this.valid();
    if (!domain) return false;
    this.removing.set(false);
    this.step.set('checking');
    const outcome = await this.runner.run({ check: domain, at: Date.now() }, () =>
      this.refusing(() =>
        this.api.checkApplicationDomain(this.organizationId(), this.node().id, domain),
      ),
    );
    this.step.set(null);
    if (!outcome.ok) return false;
    this.check.set({ domain, result: outcome.value });
    return true;
  }

  protected async save(): Promise<void> {
    const domain = this.valid();
    if (!domain || !this.changed() || this.runner.busy()) return;
    if (!this.unconfirmed()) {
      if (!(await this.look()) || !this.serving()) return;
    }
    await this.store(domain);
  }

  protected async remove(): Promise<void> {
    if (!this.removing()) {
      this.removing.set(true);
      return;
    }
    await this.store(null);
  }

  /** The address suggested, declared for the server: its record can be shown then. */
  protected async declare(addresses: readonly string[]): Promise<void> {
    const outcome = await this.runner.run({ addresses }, () =>
      this.api.setPublicAddresses(this.organizationId(), this.node().id, addresses),
    );
    if (!outcome.ok) return;
    this.current.set(outcome.value);
    this.declared.emit(outcome.value);
    this.field().nativeElement.focus();
  }

  protected async copy(value: string): Promise<void> {
    try {
      await this.clipboard(value);
      this.copied.set('Copied.');
    } catch {
      this.copied.set('Could not copy. Select the text and copy it manually.');
    }
  }

  protected cancel(): void {
    if (!this.runner.busy()) this.cancelled.emit();
  }

  private valid(): string | null {
    const domain = this.domain();
    if (!domain) this.message.set('Enter a full name such as apps.example.com.');
    return domain;
  }

  private async store(domain: string | null): Promise<void> {
    this.step.set('saving');
    const outcome = await this.runner.run({ domain }, () =>
      this.refusing(() =>
        this.api.setApplicationDomain(this.organizationId(), this.node().id, domain),
      ),
    );
    this.step.set(null);
    if (outcome.ok) this.saved.emit(outcome.value);
  }

  private async refusing<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error: unknown) {
      if (error instanceof IdentityRequestError)
        this.message.set(applicationDomainRefusal(error.problem));
      throw error;
    }
  }
}
