import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  untracked,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';

import { PageCrumbs } from '../dashboard/page-crumbs';
import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { T } from '../ui/i18n';

import { JoinTokenCard } from './join-token-card';
import { OpenPairings, type Place, type WantedServer } from './open-pairings';
import { OrderedServer } from './ordered-server';
import { ServerPairing } from './server-pairing';

/**
 * Adding a server, and nothing else: with a command (ADR 0043), an order at a provider (ADR 0044)
 * or a token. An order is followed here to its end, its deletion included.
 */
@Component({
  selector: 'sk-server-add-page',
  imports: [Icon, JoinTokenCard, OrderedServer, RouterLink, ServerPairing, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="page">
      <div class="page-head">
        <div>
          <h1 class="page-title">{{ title() | t }}</h1>
          @if (adding() !== 'order') {
            <div class="page-sub">
              {{ 'One that you already have, or one that you create at a provider.' | t }}
            </div>
          }
        </div>
        <a class="btn max-sm:w-full" [routerLink]="servers()"
          ><sk-icon name="arrow-back-up" />{{ 'Back to the servers' | t }}</a
        >
      </div>
      @switch (adding()) {
        @case ('order') {
          <sk-ordered-server
            [organizationId]="organizationId()"
            [orderId]="order()!"
            (joined)="counted()"
            (retried)="orderAgain($event)"
            (byHand)="restart('here')"
            (code)="follow({ pairing: $event })"
            (closed)="leave()"
          />
        }
        @case ('token') {
          <sk-join-token [organizationId]="organizationId()" (closed)="leave()" />
        }
        @default {
          <sk-server-pairing
            [organizationId]="organizationId()"
            [pairingId]="pairing()"
            (opened)="follow({ pairing: $event })"
            (ordered)="follow({ order: $event.id })"
            (joined)="counted()"
            (manual)="adding.set('token')"
            (closed)="leave()"
          />
        }
      }
    </div>
  `,
})
export class ServerAddPage {
  private readonly router = inject(Router);
  private readonly shell = inject(ShellContext);
  private readonly pairings = inject(OpenPairings);
  private readonly crumbs = inject(PageCrumbs);
  readonly organizationId = input.required<string>();
  /** The server being added, in the address: a reload comes back to it. */
  readonly pairing = input<string>();
  /** The server that was ordered, in the address too. */
  readonly order = input<string>();
  protected readonly adding = linkedSignal<'pairing' | 'order' | 'token'>(() => {
    // Of the organization in the address: another one starts over.
    this.organizationId();
    this.pairing();
    return this.order() ? 'order' : 'pairing';
  });
  protected readonly title = computed(() =>
    this.adding() === 'order' ? 'Server ordered at Hetzner' : 'Add a server',
  );
  protected readonly servers = computed(() => ['/orgs', this.organizationId(), 'servers']);

  constructor() {
    effect(() => {
      const trail = [{ label: 'Servers', link: this.servers() }, { label: this.title() }];
      untracked(() => {
        this.crumbs.set(trail);
      });
    });
  }

  /** Puts the server being added in the address, without a new entry in the history. */
  protected async follow(added: { pairing?: string; order?: string }): Promise<void> {
    await this.router.navigate([...this.servers(), 'new'], {
      queryParams: added,
      replaceUrl: true,
    });
  }

  /** Back to the first card, once the address no longer names the server it followed. */
  protected async restart(place: Place): Promise<void> {
    this.pairings.place.set(place);
    await this.follow({});
  }

  protected async orderAgain(wanted: WantedServer | null): Promise<void> {
    this.pairings.wanted.set(this.organizationId(), wanted);
    await this.restart('hetzner');
  }

  protected leave(): void {
    void this.router.navigate(this.servers());
  }

  /** A server came: the frame counts the connected agents. */
  protected counted(): void {
    void this.shell.refresh();
  }
}
