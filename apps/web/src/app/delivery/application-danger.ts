import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
  type WritableSignal,
} from '@angular/core';

import { IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { I18n, T } from '../ui/i18n';
import { ConfirmByName } from '../workspace/confirm-by-name';

import { type Application, DeliveryApi, type EnvironmentRef, type Volume } from './delivery-api';
import { OperationProgress } from './operation-progress';
import { volumeUse } from './volume-view';

/**
 * The actions of an application's danger zone (issue #256): maintenance, stopping it and deleting
 * it. Entering maintenance and stopping ask once more in place; deleting asks for the
 * application's name, which the server checks before it issues the confirmation.
 */
/** How long a deletion waits for its servers' cleanup: 40 tries, 3 seconds apart. */
const CLEANUP_ATTEMPTS = 40;
const CLEANUP_WAIT_MS = 3_000;

@Component({
  selector: 'sk-application-danger',
  imports: [ConfirmByName, OperationProgress, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-3.5' },
  template: `
    @if (runner.problem(); as problem) {
      <div class="alert" role="alert">{{ problem | t }}</div>
    }
    <div class="overflow-hidden rounded-2xl border border-[rgb(255_92_92/35%)] bg-black">
      <div class="flex items-center justify-between gap-4 px-5 py-4 max-sm:flex-wrap">
        <div>
          <div class="text-[13.5px]">
            {{ (maintenance() ? 'Leave maintenance' : 'Enter maintenance') | t }}
          </div>
          <div class="mt-[3px] text-[12px] text-mute2">{{ maintenanceHint() | t }}</div>
        </div>
        @if (maintenance()) {
          <button
            class="btn"
            type="button"
            [disabled]="busy() || deploying()"
            (click)="changeMaintenance('leave')"
          >
            {{ (runner.busy() ? 'Leaving…' : 'Disable') | t }}
          </button>
        } @else if (entering()) {
          <div class="flex flex-wrap gap-2.5">
            <button
              class="btn btn-danger"
              type="button"
              [disabled]="!canEnter()"
              (click)="changeMaintenance('enter')"
            >
              {{ (runner.busy() ? 'Entering…' : 'Enable it now') | t }}
            </button>
            <button
              class="btn"
              type="button"
              [disabled]="runner.busy()"
              (click)="ask(entering, false)"
            >
              {{ 'Keep it live' | t }}
            </button>
          </div>
        } @else {
          <button
            class="btn btn-danger"
            type="button"
            [disabled]="!canEnter()"
            (click)="ask(entering, true)"
          >
            {{ 'Enable' | t }}
          </button>
        }
      </div>
      <div
        class="flex items-center justify-between gap-4 border-t border-line2 px-5 py-4 max-sm:flex-wrap"
      >
        <div>
          <div class="text-[13.5px]">
            {{ (startable() ? 'Start the application' : 'Stop the application') | t }}
          </div>
          <div class="mt-[3px] text-[12px] text-mute2">
            {{
              (running()
                ? 'Its routes and replicas are removed, and their room on the servers is freed. Releases and history are kept; deploying starts it again.'
                : startable()
                  ? 'It is stopped. Starting it deploys again the version it ran before the stop.'
                  : 'It has no running replica.'
              ) | t
            }}
          </div>
        </div>
        @if (startable() && !running()) {
          <button
            class="btn"
            type="button"
            [disabled]="busy() || deploying()"
            (click)="start.emit()"
          >
            {{ 'Start' | t }}
          </button>
        } @else if (stopping()) {
          <div class="flex flex-wrap gap-2.5">
            <button class="btn btn-danger" type="button" [disabled]="!canStop()" (click)="stop()">
              {{ (runner.busy() ? 'Stopping…' : 'Stop it now') | t }}
            </button>
            <button
              class="btn"
              type="button"
              [disabled]="runner.busy()"
              (click)="ask(stopping, false)"
            >
              {{ 'Keep it running' | t }}
            </button>
          </div>
        } @else {
          <button
            class="btn btn-danger"
            type="button"
            [disabled]="!canStop()"
            (click)="ask(stopping, true)"
          >
            {{ 'Stop' | t }}
          </button>
        }
      </div>
      <!-- What a stop under way asks its servers, step by step. -->
      @if (stopRun(); as run) {
        <div class="px-5 pb-4">
          <sk-operation-progress
            [environment]="environment()"
            [applicationId]="application().id"
            [deploymentId]="run"
            [title]="'Stopping the application'"
            [revision]="revision()"
          />
        </div>
      }
      <div
        class="flex items-center justify-between gap-4 border-t border-line2 px-5 py-4 max-sm:flex-wrap"
      >
        <div>
          <div class="text-[13.5px]">{{ 'Delete the application' | t }}</div>
          <div class="mt-[3px] text-[12px] text-mute2">
            {{
              (running() || deploying()
                ? 'Stop it first: an application is deleted only when nothing of it runs.'
                : 'Its releases, deployments and domains are deleted with it. The audit log is kept.'
              ) | t
            }}
          </div>
        </div>
        <button
          class="btn btn-danger"
          type="button"
          [disabled]="busy() || running() || deploying() || deleting()"
          (click)="ask(deleting, true)"
        >
          {{ 'Delete' | t }}
        </button>
      </div>
    </div>
    @if (deleting()) {
      <sk-confirm-by-name
        [heading]="i18n.t('Delete {name}', { name: application().name })"
        [resourceName]="application().name"
        [fieldLabel]="i18n.t('Application name')"
        [actionLabel]="i18n.t('Delete the application')"
        [busyLabel]="i18n.t('Deleting…')"
        [keepLabel]="i18n.t('Keep the application')"
        [typeLabel]="i18n.t('This cannot be undone. Type its name to confirm:')"
        [busy]="runner.busy()"
        [blocked]="!!runner.cooldown()"
        (confirmed)="remove($event)"
        (cancelled)="ask(deleting, false)"
      >
        @if (cleaning()) {
          <p role="status" class="text-fg2">
            {{
              'Its servers are removing what they still hold of it: its routes and containers. It is deleted as soon as they confirm.'
                | t
            }}
          </p>
        }
        @if (volumes().length) {
          <p>
            {{
              "Its files are kept: these volumes stay on their servers, and nothing uses them any more. Delete them from the environment's page once you no longer need them."
                | t
            }}
          </p>
          <ul class="my-2 flex flex-col gap-1">
            @for (volume of volumes(); track volume.id) {
              <li class="font-mono text-[12.5px] wrap-anywhere text-fg2">
                @let use = held(volume);
                {{ volume.name }} · {{ volume.nodeName }} ·
                <span class="inline-block">{{ use.t | t: use.values }}</span>
              </li>
            }
          </ul>
        }
      </sk-confirm-by-name>
    }
  `,
})
export class ApplicationDanger {
  private readonly api = inject(DeliveryApi);
  protected readonly runner = inject(MutationRunner);
  protected readonly i18n = inject(I18n);
  readonly environment = input.required<EnvironmentRef>();
  readonly application = input.required<Pick<Application, 'id' | 'name'>>();
  /** True while a replica of the application is placed on a server. */
  readonly running = input.required<boolean>();
  /** True when the application was stopped and the version it ran can be started again. */
  readonly startable = input(false);
  /** Start was clicked: the page deploys the stopped version again. */
  readonly start = output();
  /** True while a deployment of the application, a stop included, has not finished. */
  readonly deploying = input.required<boolean>();
  /** A stop was queued: the page reloads the deployments and follows it. */
  readonly stopped = output();
  /** The deployment of a stop under way, whose steps are shown; null when none runs. */
  readonly stopRun = input<string | null>(null);
  /** Moves when the page learnt that something changed. */
  readonly revision = input(0);
  /** The application no longer exists. */
  readonly deleted = output();
  /** True when visitors see the maintenance page (ADR 0025). */
  readonly maintenance = input(false);
  /** True when the application has a domain, so a route to show the page on. */
  readonly domain = input(false);
  /** Its volumes, detached ones included: they outlive it (ADR 0038). */
  readonly volumes = input<readonly Volume[]>([]);
  protected readonly held = volumeUse;
  /** Entering or leaving maintenance was queued: the page reloads the deployments. */
  readonly maintenanceChanged = output();
  protected readonly entering = signal(false);
  protected readonly stopping = signal(false);
  protected readonly maintenanceHint = computed(() => {
    if (this.maintenance())
      return 'Visitors see the maintenance page and the replicas keep running. Disabling it sends visitors to them again.';
    if (!this.running()) return 'It has no running replica.';
    if (!this.domain())
      return 'It has no domain, so there is no route to show a maintenance page on.';
    return 'Caddy serves a maintenance page; containers keep running.';
  });
  protected readonly deleting = signal(false);
  /** Its servers were asked to remove what they still hold of it; the deletion follows. */
  protected readonly cleaning = signal(false);

  protected busy(): boolean {
    return this.runner.busy() || !!this.runner.cooldown();
  }

  /**
   * What entering maintenance needs, checked again on the second click: a deployment may have
   * started, or the replicas or the domain gone, since the question was asked.
   */
  protected canEnter(): boolean {
    return !this.busy() && this.running() && !this.deploying() && this.domain();
  }

  /** What stopping needs, on both clicks for the same reason. */
  protected canStop(): boolean {
    return !this.busy() && this.running() && !this.deploying();
  }

  /**
   * Opens or closes one of the two questions. Each time starts a new attempt: a refusal left by
   * the previous one (a 409 while a deployment ran, for example) would otherwise make every later
   * click do nothing. A wait the server asked for is kept.
   */
  protected ask(question: WritableSignal<boolean>, open: boolean): void {
    this.runner.reset();
    question.set(open);
  }

  protected async changeMaintenance(change: 'enter' | 'leave'): Promise<void> {
    if (change === 'leave') this.runner.reset();
    const outcome = await this.runner.run({ maintenance: this.application().id, change }, () =>
      this.api.maintenance(this.environment(), this.application().id, change),
    );
    this.entering.set(false);
    if (outcome.ok) this.maintenanceChanged.emit();
  }

  protected async stop(): Promise<void> {
    const outcome = await this.runner.run({ stop: this.application().id }, () =>
      this.api.stop(this.environment(), this.application().id),
    );
    this.stopping.set(false);
    if (outcome.ok) this.stopped.emit();
  }

  protected async remove(name: string): Promise<void> {
    const application = this.application();
    const outcome = await this.runner.run(
      { delete: application.id, name },
      async (_key, isCurrent) => {
        const confirmation = await this.api.confirmDeletion(
          this.environment().organizationId,
          application,
          name,
        );
        // A server that may still hold its containers or routes is asked to remove them first,
        // and the deletion waits for it (#474): the same confirmation, unspent, asks again.
        for (let attempt = 1; ; attempt++) {
          try {
            await this.api.deleteApplication(this.environment(), application.id, confirmation);
            return;
          } catch (error: unknown) {
            const pending =
              error instanceof IdentityRequestError &&
              error.problem?.code === 'application_cleanup_pending';
            if (!pending || attempt >= CLEANUP_ATTEMPTS || !isCurrent()) throw error;
            this.cleaning.set(true);
            await new Promise((resolve) => setTimeout(resolve, CLEANUP_WAIT_MS));
          }
        }
      },
    );
    this.cleaning.set(false);
    if (outcome.ok) this.deleted.emit();
    else this.deleting.set(false);
  }
}
