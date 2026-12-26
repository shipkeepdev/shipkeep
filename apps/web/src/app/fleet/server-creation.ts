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

import { ShellContext } from '../shell/shell-context';
import { T } from '../ui/i18n';

import { OpenPairings } from './open-pairings';
import { ProviderConnection } from './provider-connection';
import { ServerCatalogue } from './server-catalogue';
import { ServerChoice } from './server-choice';
import { type ServerOrder, type ServerProvider, ServerOrdersApi } from './server-orders-api';

/**
 * Ordering a server at Hetzner (ADR 0044). Its key is asked once, after the first choice: nobody
 * creates one before knowing what it buys, and at what price. Owners only.
 */
@Component({
  selector: 'sk-server-creation',
  imports: [ProviderConnection, ServerCatalogue, ServerChoice, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (!owner()) {
      <p class="m-0 max-w-[640px] text-[13.5px] leading-[1.55] text-fg2">
        {{
          'A server costs money every month: only an owner of the organization orders one. Ask one of them, or add a server you already have.'
            | t
        }}
      </p>
    } @else if (failed()) {
      <div class="flex flex-col gap-4">
        <div class="alert" role="alert">
          {{ 'The service is temporarily unavailable. Try again shortly.' | t }}
        </div>
        <button type="button" class="btn self-start" (click)="load(organizationId())">
          {{ 'Try again' | t }}
        </button>
      </div>
    } @else if (provider() === undefined) {
      <p class="m-0 text-[13px] text-mute" role="status">{{ 'Loading…' | t }}</p>
    } @else if (!provider() && !connecting()) {
      <sk-server-catalogue host="hetzner" (connect)="begin($event)" />
    } @else if (provider() && !connecting()) {
      <sk-server-choice
        [organizationId]="organizationId()"
        [provider]="provider()!"
        (ordered)="ordered.emit($event)"
        (rekey)="turn(true)"
      />
    } @else {
      <sk-provider-connection
        [organizationId]="organizationId()"
        [connected]="provider() ?? null"
        (changed)="provider.set($event); turn(false)"
        (cancelled)="turn(false)"
      />
    }
  `,
})
export class ServerCreation {
  private readonly api = inject(ServerOrdersApi);
  private readonly shell = inject(ShellContext);
  private readonly pairings = inject(OpenPairings);
  readonly organizationId = input.required<string>();
  readonly ordered = output<ServerOrder>();
  /** Something else shows, which is read from its top. */
  readonly turned = output();
  /** Undefined until it is read, null when none is connected. */
  protected readonly provider = signal<ServerProvider | null | undefined>(undefined);
  protected readonly failed = signal(false);
  /** The key is asked, for the first time or to take the place of another. */
  protected readonly connecting = signal(false);
  /** A role that could not be read is left to the API, which refuses anybody else. */
  protected readonly owner = computed(() =>
    ['owner', null].includes(this.shell.roleIn(this.organizationId())),
  );
  #loads = 0;

  constructor() {
    effect(() => {
      const organizationId = this.organizationId();
      untracked(() => {
        this.connecting.set(false);
        void this.load(organizationId);
      });
    });
  }

  /** What is chosen before the key is what the prices of the day begin with. */
  protected begin(type: string): void {
    this.pairings.wanted.set(this.organizationId(), { name: '', place: '', type });
    this.turn(true);
  }
  protected turn(connecting: boolean): void {
    this.connecting.set(connecting);
    this.turned.emit();
  }

  protected async load(organizationId: string): Promise<void> {
    const load = ++this.#loads;
    this.provider.set(undefined);
    this.failed.set(false);
    const providers = await this.api.providers(organizationId).catch(() => null);
    if (load !== this.#loads) return;
    this.failed.set(!providers);
    if (providers) this.provider.set(providers.at(0) ?? null);
  }
}
