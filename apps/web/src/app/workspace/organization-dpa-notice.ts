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

import { LegalGate } from '../identity/legal-gate';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';

import { type OrganizationDpa, WorkspaceApi } from './workspace-api';

/**
 * Above every page of an organization whose data processing agreement changed (ADR 0037, section
 * 9): until an owner accepts the new version, it does nothing new. Its owners accept it here; its
 * other members learn why their changes are refused, and who can lift it.
 */
@Component({
  selector: 'sk-organization-dpa-notice',
  imports: [Icon, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (waiting(); as status) {
      <section class="note note-warn mb-4" aria-labelledby="organization-dpa-title">
        <sk-icon name="file-certificate" class="text-amber" />
        <div class="flex min-w-0 flex-1 flex-col gap-2">
          <h2 id="organization-dpa-title" class="text-[13px] font-medium text-fg">
            {{ 'The data processing agreement changed' | t }}
          </h2>
          <p>
            {{
              'Until an owner accepts version {version}, this organization does nothing new: no deployment, no new server, no change of settings. What runs keeps running, and everything can still be read.'
                | t: { version: status.dpa.version }
            }}
          </p>
          <a
            [href]="status.dpa.url"
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex items-center gap-1 self-start text-fg3 underline hover:text-fg"
            >{{ 'Read the data processing agreement' | t
            }}<sk-icon name="external-link" class="text-[13px]"
          /></a>
          @if (status.canAccept) {
            @if (runner.problem(); as problem) {
              <p class="text-rose" role="alert">{{ problem | t }}</p>
            }
            <div class="flex items-start gap-2.5">
              <input
                id="organization-dpa-accept"
                class="check"
                type="checkbox"
                [checked]="accepted()"
                [disabled]="runner.busy()"
                (change)="tick(checkbox($event))"
              />
              <label for="organization-dpa-accept" class="check-label">{{
                'I accept the data processing agreement, version {version}, for this organization.'
                  | t: { version: status.dpa.version }
              }}</label>
            </div>
            <div>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                [disabled]="!accepted() || runner.busy() || !!runner.cooldown()"
                (click)="accept()"
              >
                {{ (runner.busy() ? 'Working…' : 'Accept for this organization') | t }}
              </button>
            </div>
          } @else {
            <p>{{ 'Only an owner of this organization can accept it.' | t }}</p>
          }
        </div>
      </section>
    }
  `,
})
export class OrganizationDpaNotice {
  readonly organizationId = input.required<string>();
  private readonly api = inject(WorkspaceApi);
  private readonly gate = inject(LegalGate);
  protected readonly runner = inject(MutationRunner);
  private readonly status = signal<{ id: string; dpa: OrganizationDpa } | null>(null);
  /** The DPA to accept, for the organization shown: nothing when accepted or not asked. */
  protected readonly waiting = computed(() => {
    const current = this.status();
    if (current?.id !== this.organizationId()) return null;
    const { dpa, accepted, canAccept } = current.dpa;
    return dpa && !accepted ? { dpa, canAccept } : null;
  });
  /** What the box was ticked for: that organization and version only, never one shown later. */
  private readonly ticked = signal<{ id: string; version: string } | null>(null);
  protected readonly accepted = computed(() => {
    const ticked = this.ticked();
    return (
      ticked !== null &&
      ticked.id === this.organizationId() &&
      ticked.version === this.waiting()?.dpa.version
    );
  });
  #turn = 0;

  constructor() {
    // On each organization, and again whenever one of its changes is refused for its DPA.
    effect(() => {
      const id = this.organizationId();
      this.gate.dpaRefused();
      untracked(() => {
        void this.load(id);
      });
    });
  }

  protected checkbox(event: Event): boolean {
    return (event.target as HTMLInputElement).checked;
  }

  protected tick(checked: boolean): void {
    const version = this.waiting()?.dpa.version;
    this.ticked.set(checked && version ? { id: this.organizationId(), version } : null);
  }

  protected async accept(): Promise<void> {
    const ticked = this.ticked();
    if (!ticked || !this.accepted()) return;
    const { id, version } = ticked;
    // Ticking the box again is a new attempt, after a refusal too.
    if (this.runner.restartRequired()) this.runner.reset();
    const outcome = await this.runner.run({ id, version }, () => this.api.acceptDpa(id, version));
    if (!outcome.ok && this.runner.problemCode() !== 'legal_version_changed') return;
    this.ticked.set(null);
    // Accepted, or a newer version came meanwhile: show what is current now, for this
    // organization only if it is still the one shown.
    if (id === this.organizationId()) await this.load(id);
  }

  private async load(id: string): Promise<void> {
    if (!id) return;
    const turn = ++this.#turn;
    try {
      const dpa = await this.api.organizationDpa(id);
      if (turn === this.#turn) this.status.set({ id, dpa });
    } catch {
      // Nothing to say then: a refusal of new work still explains itself where it happens.
      if (turn === this.#turn) this.status.set(null);
    }
  }
}
