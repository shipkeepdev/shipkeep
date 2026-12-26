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
import { type BillLine, ServerBill } from './server-bill';
import {
  freeName,
  modelName,
  modelParts,
  modelsIn,
  placeName,
  placesOf,
  SHOWN_MODELS,
  suggestedModel,
} from './server-offers';
import { refusedText } from './server-order-view';
import {
  type ServerOffer,
  type ServerOffers,
  type ServerOrder,
  type ServerProvider,
  ServerOrdersApi,
} from './server-orders-api';
import { ServerPlaces } from './server-places';
import { ServerPlans } from './server-plans';
import { raw, type Text } from './server-view';

type Field = 'name' | 'key' | 'password' | 'totp';
/** The public key given to the server: none, or the number the provider knows it by. */
type KeyChoice = number | 'none' | null;

/** Refusals that change what may be chosen: the offers are read again. */
const OUTDATED: ReadonlySet<string> = new Set(['provider_sold_out', 'server_price_changed']);

/** Chooses a server at Hetzner, and orders it at the price shown (ADR 0044). */
@Component({
  selector: 'sk-server-choice',
  imports: [
    ...SELECT_PARTS,
    ProofFields,
    ReactiveFormsModule,
    Said,
    ServerBill,
    ServerPlaces,
    ServerPlans,
    T,
  ],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (offers(); as sold) {
      <form
        class="grid grid-cols-[minmax(0,1fr)_minmax(300px,360px)] items-start gap-7 max-lg:grid-cols-1"
        [formGroup]="form"
        (ngSubmit)="order()"
      >
        <div class="flex min-w-0 flex-col gap-5">
          <h3 id="order-model-label" class="m-0 text-[14px] font-medium text-fg">
            {{ 'Server' | t }}
          </h3>
          <sk-server-places
            [places]="placeChoices()"
            [chosen]="chosen().place"
            (choose)="form.controls.place.setValue($event)"
          />
          <div class="flex min-w-0 flex-col gap-2.5">
            <sk-server-plans
              labelledby="order-model-label"
              [plans]="shownModels()"
              [chosen]="chosen().type"
              (choose)="form.controls.type.setValue($event)"
            />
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
            <section
              class="flex flex-col gap-3.5 rounded-xl border border-line p-4"
              aria-labelledby="order-bill-label"
            >
              <h3 id="order-bill-label" class="m-0 text-[14px] font-medium text-fg">
                {{ 'What you pay {host}' | t: { host: 'Hetzner' } }}
              </h3>
              <sk-server-bill
                [lines]="lines()"
                [label]="{ t: 'A month at most, before tax' }"
                [total]="price()"
                [below]="taxed(one)"
              />
              <p class="m-0 text-[12.5px] leading-[1.55] text-mute">
                {{
                  '{host} bills your own account by the hour, even switched off, until the server is deleted. Shipkeep adds nothing to the price.'
                    | t: { host: 'Hetzner' }
                }}
              </p>
            </section>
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
  protected readonly placeChoices = computed(() =>
    this.places().map(({ id, city }) => ({ id, name: city })),
  );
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
    const recommended = suggestedModel(models);
    return (this.all() ? models : models.slice(0, SHOWN_MODELS)).map((offer) => ({
      ...modelParts(offer),
      id: offer.type,
      name: modelName(offer.type),
      price: this.i18n.money(offer.monthly.net, currency),
      recommended: offer === recommended,
      available: offer.available,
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
    const wanted = this.pairings.wanted.of(this.organizationId());
    this.pairings.wanted.set(this.organizationId(), null);
    const places = placesOf(offers);
    const kept = places.find(({ id }) => id === (wanted?.place || place.value)) ?? places.at(0);
    if (wanted) {
      name.setValue(wanted.name);
      this.form.controls.type.setValue(wanted.type ?? '');
    }
    if (!name.value) {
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

  protected taxed({ monthly: { net, gross } }: ServerOffer): BillLine | undefined {
    return gross === net
      ? undefined
      : { label: { t: 'With tax' }, value: raw(this.money('gross')) };
  }
  protected lines(): readonly BillLine[] {
    return [
      {
        label: {
          t: '{model} in {place}, Ubuntu 24.04',
          values: { model: this.model(), place: this.city() },
        },
        value: raw(this.price()),
      },
      { label: { t: 'IPv4 address' }, value: { t: 'Included' } },
    ];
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
