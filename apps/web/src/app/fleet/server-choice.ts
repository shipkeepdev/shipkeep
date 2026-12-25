import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { merge } from 'rxjs';

import { IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { ShellContext } from '../shell/shell-context';
import { I18n, T } from '../ui/i18n';
import { SELECT_PARTS } from '../ui/select';
import { recoverOnEdit } from '../workspace/form-recovery';
import { required } from '../workspace/validators';

import { OpenPairings } from './open-pairings';
import { proofControls, proofErrors, ProofFields, proofOf } from './proof-fields';
import { Said } from './said';
import {
  freeName,
  modelDetail,
  modelName,
  modelPower,
  modelsIn,
  placeName,
  placesOf,
  SHOWN_MODELS,
  suggestedModel,
} from './server-offers';
import { refusedText } from './server-order-view';
import {
  type ServerOffers,
  type ServerOrder,
  type ServerProvider,
  ServerOrdersApi,
} from './server-orders-api';
import type { Text } from './server-view';

type Field = 'name' | 'key' | 'password' | 'totp';
/** The public key given to the server: none, or the number the provider knows it by. */
type KeyChoice = number | 'none' | null;

/** Refusals that change what may be chosen: the offers are read again. */
const OUTDATED: ReadonlySet<string> = new Set(['provider_sold_out', 'server_price_changed']);

/** Chooses a server at Hetzner, and orders it at the price shown (ADR 0044). */
@Component({
  selector: 'sk-server-choice',
  imports: [...SELECT_PARTS, ProofFields, ReactiveFormsModule, Said, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (offers(); as sold) {
      <form
        class="grid grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-10 max-lg:grid-cols-1 max-lg:gap-7"
        [formGroup]="form"
        (ngSubmit)="order()"
      >
        <div class="flex min-w-0 flex-col gap-5">
          <div
            class="flex min-w-0 flex-col gap-2"
            role="radiogroup"
            aria-labelledby="order-place-label"
          >
            <div id="order-place-label" class="text-[12px] text-fg3">{{ 'Place' | t }}</div>
            <div class="flex flex-wrap gap-2">
              @for (place of places(); track place.id) {
                <label
                  class="cursor-pointer rounded-lg border px-3 py-[7px] text-[13px] has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-rose"
                  [class]="
                    chosen().place === place.id
                      ? 'border-fg bg-sel text-fg'
                      : 'border-ctl text-fg3 hover:text-fg'
                  "
                >
                  <input
                    type="radio"
                    class="sr-only"
                    formControlName="place"
                    [value]="place.id"
                  />{{ place.city | t }}
                </label>
              }
            </div>
          </div>
          <div
            class="flex min-w-0 flex-col gap-2"
            role="radiogroup"
            aria-labelledby="order-model-label"
          >
            <div id="order-model-label" class="text-[12px] text-fg3">{{ 'Model' | t }}</div>
            <div class="overflow-hidden rounded-xl border border-line">
              @for (model of shownModels(); track model.offer.type; let first = $first) {
                <label
                  class="flex items-center gap-3.5 px-4 py-3 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:-outline-offset-2 has-[input:focus-visible]:outline-rose"
                  [class.border-t]="!first"
                  [class.border-line2]="!first"
                  [class.bg-sel]="model.chosen"
                  [class]="model.offer.available ? 'cursor-pointer' : 'opacity-55'"
                >
                  <input
                    type="radio"
                    class="sr-only"
                    formControlName="type"
                    [value]="model.offer.type"
                    [attr.disabled]="model.offer.available ? null : ''"
                  />
                  <span
                    class="grid size-[16px] shrink-0 place-items-center rounded-full border"
                    [class]="model.chosen ? 'border-paper' : 'border-ctl2'"
                    aria-hidden="true"
                  >
                    @if (model.chosen) {
                      <span class="size-[8px] rounded-full bg-paper"></span>
                    }
                  </span>
                  <span class="min-w-0 flex-1">
                    <span class="block text-[13.5px] text-fg">{{ model.power | said }}</span>
                    <span class="block text-[12px] text-mute">{{ model.detail | said }}</span>
                  </span>
                  <span class="shrink-0 text-right text-[13.5px] text-fg">
                    @if (model.offer.available) {
                      {{ model.price }}
                      <span class="block text-[11.5px] text-mute">{{ 'a month' | t }}</span>
                    } @else {
                      <span class="text-mute">{{ 'Sold out' | t }}</span>
                    }
                  </span>
                </label>
              }
            </div>
            @if (hiddenModels(); as n) {
              <button
                type="button"
                class="cursor-pointer self-start text-[12.5px] text-mute underline decoration-ctl2 underline-offset-4 hover:text-fg"
                (click)="all.set(true)"
              >
                {{ others(n) | said }}
              </button>
            }
          </div>
        </div>
        <div class="flex min-w-0 flex-col gap-4">
          <div class="flex min-w-0 flex-col gap-1.5">
            <label for="order-name" class="text-[12px] text-fg3">{{ 'Name' | t }}</label>
            <input
              id="order-name"
              class="input"
              formControlName="name"
              maxlength="40"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              aria-describedby="order-name-hint order-name-error"
              [attr.aria-invalid]="errors().name ? 'true' : null"
            />
            <span id="order-name-hint" class="field-hint mt-0">{{
              'Lowercase letters, digits and hyphens.' | t
            }}</span>
            <p id="order-name-error" class="field-error mt-0" role="alert">
              @if (errors().name; as error) {
                {{ error | said }}
              }
            </p>
          </div>
          <div class="flex min-w-0 flex-col gap-1.5">
            <label for="order-key" class="text-[12px] text-fg3">{{ 'Your SSH key' | t }}</label>
            <sk-select
              id="order-key"
              formControlName="key"
              [placeholder]="'Choose a key' | t"
              ariaDescribedby="order-key-hint order-key-error"
              [ariaInvalid]="!!errors().key"
            >
              @for (key of sold.publicKeys; track key.id) {
                <sk-option [value]="key.id" [label]="key.name" />
              }
              <sk-option value="none" [label]="'None' | t" />
            </sk-select>
            <span id="order-key-hint" class="field-hint mt-0 leading-[1.45]">{{
              (sold.publicKeys.length
                ? 'To enter the server yourself. Shipkeep has no SSH access to it.'
                : 'Your Hetzner project has none. Add one there to enter the server yourself: Shipkeep has no SSH access to it.'
              ) | t
            }}</span>
            <p id="order-key-error" class="field-error mt-0" role="alert">
              @if (errors().key; as error) {
                {{ error | said }}
              }
            </p>
          </div>
          @if (offer(); as one) {
            <div class="rounded-xl border border-line px-4 py-3.5">
              <div class="flex items-baseline justify-between gap-4">
                <span class="text-[13px] text-fg2">{{
                  '{model} in {place}, Ubuntu 24.04' | t: { model: model(), place: city() }
                }}</span>
                <span class="shrink-0 text-[19px] text-fg">{{ price() }}</span>
              </div>
              <p class="m-0 mt-1.5 text-[12.5px] leading-[1.55] text-mute">
                {{ terms() | said }}
              </p>
            </div>
          }
          <sk-proof-fields prefix="order" [controls]="form.controls" [errors]="errors()" />
          @if (refused(); as text) {
            <div class="alert" role="alert">{{ text | said }}</div>
          } @else if (runner.problem(); as text) {
            <div class="alert" role="alert">{{ text | t }}</div>
          }
          <button
            type="submit"
            class="btn btn-primary self-start max-sm:self-stretch"
            [disabled]="held() || !offer()"
          >
            @if (runner.busy()) {
              {{ 'Ordering…' | t }}
            } @else if (offer()) {
              {{ 'Order at {price} a month' | t: { price: price() } }}
            } @else {
              {{ 'Choose a model' | t }}
            }
          </button>
          <button
            type="button"
            class="cursor-pointer self-start text-[12.5px] text-mute underline decoration-ctl2 underline-offset-4 hover:text-fg"
            [disabled]="runner.busy()"
            (click)="rekey.emit()"
          >
            {{ 'Change the Hetzner key, which ends in {hint}' | t: { hint: provider().keyHint } }}
          </button>
        </div>
      </form>
    } @else if (unread(); as text) {
      <div class="flex flex-col gap-4">
        <div class="alert" role="alert">{{ text | said }}</div>
        <div class="flex flex-wrap gap-2.5">
          <button type="button" class="btn btn-primary" (click)="load()">
            {{ 'Try again' | t }}
          </button>
          <button type="button" class="btn" (click)="rekey.emit()">
            {{ 'Change the key' | t }}
          </button>
        </div>
      </div>
    } @else {
      <p class="m-0 text-[13px] text-mute" role="status">
        {{ 'Reading what Hetzner sells now…' | t }}
      </p>
    }
  `,
})
export class ServerChoice {
  private readonly api = inject(ServerOrdersApi);
  private readonly shell = inject(ShellContext);
  private readonly i18n = inject(I18n);
  private readonly pairings = inject(OpenPairings);
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  readonly provider = input.required<ServerProvider>();
  readonly ordered = output<ServerOrder>();
  /** The key does not work any more, or another one is to take its place. */
  readonly rekey = output();

  protected readonly offers = signal<ServerOffers | null>(null);
  /** Why the offers could not be read. */
  protected readonly unread = signal<Text | null>(null);
  protected readonly all = signal(false);
  protected readonly errors = signal<Partial<Record<Field, Text>>>({});
  protected readonly refused = signal<Text | null>(null);
  protected readonly form = new FormGroup({
    place: new FormControl('', { nonNullable: true }),
    type: new FormControl('', { nonNullable: true }),
    name: new FormControl('', {
      nonNullable: true,
      validators: [required, Validators.pattern(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/)],
    }),
    key: new FormControl<KeyChoice>(null),
    ...proofControls(),
  });
  private readonly place = toSignal(this.form.controls.place.valueChanges, { initialValue: '' });
  private readonly type = toSignal(this.form.controls.type.valueChanges, { initialValue: '' });
  protected readonly chosen = computed(() => ({ place: this.place(), type: this.type() }));
  protected readonly held = computed(() => this.runner.busy() || !!this.runner.cooldown());

  protected readonly places = computed(() => {
    const offers = this.offers();
    return offers ? placesOf(offers) : [];
  });
  private readonly models = computed(() => {
    const offers = this.offers();
    return offers ? modelsIn(offers, this.place()) : [];
  });
  /** Only what is left can be ordered. */
  protected readonly offer = computed(() =>
    this.models().find(({ type, available }) => available && type === this.type()),
  );
  protected readonly shownModels = computed(() => {
    const currency = this.offers()?.currency ?? 'EUR';
    const models = this.models();
    return (this.all() ? models : models.slice(0, SHOWN_MODELS)).map((offer) => ({
      offer,
      power: modelPower(offer),
      detail: modelDetail(offer),
      price: this.i18n.money(offer.monthly.net, currency),
      chosen: offer.type === this.type(),
    }));
  });
  protected readonly hiddenModels = computed(
    () => this.models().length - this.shownModels().length,
  );
  protected readonly model = computed(() => modelName(this.offer()?.type ?? ''));
  protected readonly city = computed(() =>
    this.i18n.t(placeName(this.offers(), this.offer()?.place ?? '')),
  );
  protected readonly price = computed(() => this.money('net'));
  protected readonly terms = computed((): Text => {
    const monthly = this.offer()?.monthly;
    return monthly && monthly.gross !== monthly.net
      ? {
          t: 'A month at most, without tax ({gross} with it), IPv4 address included. Hetzner bills it by the hour, even switched off, until it is deleted.',
          values: { gross: this.money('gross') },
        }
      : {
          t: 'A month at most, without tax, IPv4 address included. Hetzner bills it by the hour, even switched off, until it is deleted.',
        };
  });
  /** The orders there were when the page opened: another one can only be the one just sent. */
  #known: ReadonlySet<string> = new Set();
  #loads = 0;

  constructor() {
    recoverOnEdit(this.form, this.runner);
    // A message goes with the value it was about.
    for (const field of ['name', 'key', 'password', 'totp'] as const)
      // Merged: the controls hold different types, and a union of streams cannot be subscribed to.
      merge(this.form.controls[field].valueChanges)
        .pipe(takeUntilDestroyed())
        .subscribe(() => {
          this.errors.update((errors) => ({ ...errors, [field]: undefined }));
        });
    this.form.controls.place.valueChanges.pipe(takeUntilDestroyed()).subscribe((place) => {
      this.settle(place);
    });
    effect(() => {
      this.organizationId();
      this.provider();
      untracked(() => void this.load());
    });
  }

  protected async load(): Promise<void> {
    const load = ++this.#loads;
    this.unread.set(null);
    const [offers, orders] = await Promise.all([
      this.api
        .offers(this.organizationId(), this.provider().id)
        .catch((error: unknown): Text => offersError(error)),
      this.orders(),
    ]);
    if (load !== this.#loads) return;
    if ('t' in offers) {
      this.offers.set(null);
      this.unread.set(offers);
      return;
    }
    this.#known = new Set(orders.map(({ id }) => id));
    this.offers.set(offers);
    this.begin(offers, orders);
  }

  /** What was chosen before if it is still sold, otherwise the first place and a fair model. */
  private begin(offers: ServerOffers, orders: readonly ServerOrder[]): void {
    const { place, name, key } = this.form.controls;
    const wanted = this.pairings.wanted();
    this.pairings.wanted.set(null);
    const places = placesOf(offers);
    const kept = places.find(({ id }) => id === (wanted?.place ?? place.value)) ?? places.at(0);
    if (wanted) {
      name.setValue(wanted.name);
      this.form.controls.type.setValue(wanted.type ?? '');
    } else if (!name.value) {
      const nodes = this.shell.nodes() ?? [];
      name.setValue(freeName([...nodes, ...orders].map((one) => one.name)));
    }
    if (key.value === null) {
      // One key is the person's own; among several, only they know which.
      const [first, ...more] = offers.publicKeys;
      if (!more.length) key.setValue(offers.publicKeys.length ? first.id : 'none');
    }
    place.setValue(kept?.id ?? '');
    if (wanted && wanted.type === null) this.form.controls.type.setValue('');
  }

  /** Keeps the model in a place that sells it too, otherwise chooses one there. */
  private settle(place: string): void {
    const offers = this.offers();
    const models = offers ? modelsIn(offers, place) : [];
    const { type } = this.form.controls;
    const at = models.findIndex((one) => one.available && one.type === type.value);
    if (at >= SHOWN_MODELS) this.all.set(true);
    if (at < 0) type.setValue(suggestedModel(models)?.type ?? '');
  }

  protected others(n: number): Text {
    return {
      t: 'See the other model',
      count: { n, other: 'See the {n} other models' },
    };
  }

  private money(part: 'net' | 'gross'): string {
    const offer = this.offer();
    return offer ? this.i18n.money(offer.monthly[part], this.offers()?.currency ?? 'EUR') : '';
  }

  private orders(): Promise<readonly ServerOrder[]> {
    return this.api.orders(this.organizationId()).catch(() => []);
  }

  /** Says what is missing; true when nothing is. */
  private complete(): boolean {
    const { name, key } = this.form.controls;
    const errors: Partial<Record<Field, Text>> = {
      ...(name.invalid
        ? {
            name: {
              t: 'Name it with 3 to 40 lowercase letters, digits and hyphens, a letter first.',
            },
          }
        : {}),
      ...(key.value === null ? { key: { t: 'Choose the key that opens the server to you.' } } : {}),
      ...proofErrors(this.form.controls, this.shell.mfa()),
    };
    this.errors.set(errors);
    return !Object.keys(errors).length;
  }

  protected async order(): Promise<void> {
    const offer = this.offer();
    const offers = this.offers();
    this.refused.set(null);
    if (!offer || !offers || !this.complete()) return;
    const { name, key } = this.form.getRawValue();
    const choice = {
      name,
      type: offer.type,
      place: offer.place,
      currency: offers.currency,
      monthly: offer.monthly,
      publicKeys: typeof key === 'number' ? [key] : [],
    };
    const outcome = await this.runner.run({ order: choice }, () =>
      this.api.order(this.organizationId(), this.provider().id, {
        ...choice,
        ...proofOf(this.form.controls),
      }),
    );
    if (outcome.ok) {
      this.ordered.emit(outcome.value);
      return;
    }
    // A one-time password serves once, whatever became of the request.
    this.form.controls.totp.reset('', { emitEvent: false });
    const code = this.runner.problemCode() ?? '';
    if (code === 'node_name_taken') {
      this.runner.reset();
      this.errors.set({ name: { t: 'Another server has this name.' } });
      return;
    }
    const refused = refusedText(code, { model: this.model(), place: this.city(), name });
    if (refused) {
      this.runner.reset();
      this.refused.set(refused);
      if (OUTDATED.has(code)) await this.load();
      return;
    }
    const status = this.runner.status() ?? 0;
    if (status === 0 || status >= 500) await this.findSent(name);
  }

  /** The answer was lost, not the order: one that left is followed, never sent again. */
  private async findSent(name: string): Promise<void> {
    const sent = (await this.orders()).find(
      (order) => order.name === name && !this.#known.has(order.id),
    );
    if (sent) this.ordered.emit(sent);
  }
}

function offersError(error: unknown): Text {
  const code = error instanceof IdentityRequestError ? error.problem?.code : undefined;
  return (
    refusedText(code ?? null) ?? {
      t: 'Hetzner does not answer. Try again in a moment: nothing was ordered.',
    }
  );
}
