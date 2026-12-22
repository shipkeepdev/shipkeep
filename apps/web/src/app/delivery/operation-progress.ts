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

import { AMBER, GREEN, GREY, RED } from '../dashboard/format';
import { T } from '../ui/i18n';

import { agentActionRow } from './agent-action-rows';
import { type AgentAction, DeliveryApi, type EnvironmentRef } from './delivery-api';

/** What each action of a stop does, in words; `{server}` is its server's name. */
const STEP_TEXT: Readonly<Partial<Record<AgentAction['kind'], string>>> = {
  removeRoute: 'Remove its route on {server}',
  stopContainer: 'Stop a replica on {server}',
  removeContainer: 'Remove the stopped replica on {server}',
  upsertRoute: 'Change its route on {server}',
};

interface Step {
  readonly id: string;
  readonly text: string;
  readonly server: string;
  readonly state: string;
  readonly color: string;
  readonly reason: string | null;
  readonly done: boolean;
}

/**
 * What a running operation of an application, such as a stop, asks its servers, step by step:
 * each action of its deployment with where it stands (issue: no sign that a stop was under way).
 * It reads them again on each `revision`, which the page moves when something changed.
 */
@Component({
  selector: 'sk-operation-progress',
  imports: [T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="rounded-lg border border-line px-4 py-3" role="status" aria-live="polite">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-[13px] text-fg2">{{ title() | t }}</span>
        @if (steps().length) {
          <span class="text-[12px] text-mute">{{
            '{done} of {total} steps done' | t: { done: done(), total: steps().length }
          }}</span>
        }
      </div>
      <div class="mt-2 h-1 overflow-hidden rounded-full bg-line2" aria-hidden="true">
        <div class="h-1 rounded-full bg-fg2 transition-[width]" [style.width.%]="percent()"></div>
      </div>
      <ol class="m-0 mt-3 flex list-none flex-col gap-1.5 p-0">
        @for (step of steps(); track step.id) {
          <li class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px]">
            <span class="dot shrink-0" [style.background]="step.color"></span>
            <span class="min-w-0 text-fg2">{{ step.text | t: { server: step.server } }}</span>
            <span class="text-mute" [style.color]="step.color"
              >{{ step.state | t }}
              @if (step.reason) {
                · {{ step.reason | t }}
              }
            </span>
          </li>
        } @empty {
          <li class="text-[12.5px] text-mute">
            {{ 'Queued: its servers are told in a moment.' | t }}
          </li>
        }
      </ol>
    </div>
  `,
})
export class OperationProgress {
  private readonly api = inject(DeliveryApi);
  readonly environment = input.required<EnvironmentRef>();
  readonly applicationId = input.required<string>();
  /** The deployment that carries the operation. */
  readonly deploymentId = input.required<string>();
  /** What the operation is, said above its steps. */
  readonly title = input.required<string>();
  /** Moves when the page learnt that something changed: the steps are read again. */
  readonly revision = input(0);
  private readonly actions = signal<readonly AgentAction[]>([]);
  /** Answers to an earlier read are dropped. */
  #read = 0;

  protected readonly steps = computed((): readonly Step[] =>
    this.actions().map((action) => {
      const row = agentActionRow(action);
      const done = action.outcome === 'succeeded';
      const underway = action.outcome === 'in_progress';
      return {
        id: action.id,
        text: STEP_TEXT[action.kind] ?? row.action,
        server: action.nodeName,
        state: underway ? 'under way' : done ? 'done' : row.result.label,
        color: underway ? AMBER : done ? GREEN : row.result.color === GREY ? GREY : RED,
        reason: row.reason,
        done,
      };
    }),
  );
  protected readonly done = computed(() => this.steps().filter((step) => step.done).length);
  protected readonly percent = computed(() => {
    const total = this.steps().length;
    return total ? Math.round((this.done() / total) * 100) : 0;
  });

  constructor() {
    effect(() => {
      const environment = this.environment();
      const applicationId = this.applicationId();
      const deploymentId = this.deploymentId();
      this.revision();
      untracked(() => void this.read(environment, applicationId, deploymentId));
    });
  }

  private async read(
    environment: EnvironmentRef,
    applicationId: string,
    deploymentId: string,
  ): Promise<void> {
    const read = ++this.#read;
    try {
      const page = await this.api.agentActions(environment, applicationId);
      if (read !== this.#read) return;
      // Newest first in the page: the steps read in the order they were asked.
      this.actions.set(
        page.items.filter((action) => action.deploymentId === deploymentId).reverse(),
      );
    } catch {
      // The steps shown stay: the next revision reads them again.
    }
  }
}
