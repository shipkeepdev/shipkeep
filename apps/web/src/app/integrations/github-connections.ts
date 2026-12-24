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
import { RouterLink } from '@angular/router';

import { IdentityRequestError } from '../identity/identity-api';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';

import { GithubApi, type RepositoryConnection } from './github-api';

/** Why an application could not be connected again, in the words of this list. */
const REFUSALS: Readonly<Record<string, string>> = {
  github_repository_unavailable:
    'The GitHub App does not reach this repository: add it to the installation on GitHub.',
  github_app_missing: 'Create the GitHub App first, from the integrations.',
  github_connection_changed: 'The GitHub App changed meanwhile. Try again.',
};

/**
 * The applications deployed from a repository no GitHub App of the organization reaches any more
 * (#844): it was replaced or removed, or installed again. They keep running; connecting one again
 * points it at the installation that reaches its repository now. For owners; shows nothing when
 * every application is connected.
 */
@Component({
  selector: 'sk-github-connections',
  imports: [Icon, RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (unread()) {
      <div class="alert flex-wrap items-center justify-between" role="alert">
        <span>{{ 'The applications of the GitHub App could not be read.' | t }}</span>
        <button type="button" class="btn btn-sm" (click)="load()">{{ 'Try again' | t }}</button>
      </div>
    } @else if (rows().length) {
      <section class="flex flex-col gap-2" aria-labelledby="github-connections-title">
        <h3 id="github-connections-title" class="text-[13px] font-medium text-fg2">
          {{ 'Applications to connect again' | t }}
        </h3>
        <p class="text-[12.5px] leading-[1.5] text-mute2">
          {{
            'They keep running, and no longer follow their repository: the GitHub App was replaced or installed again since. Install it on their repositories, then connect them.'
              | t
          }}
        </p>
        <ul class="card m-0 flex list-none flex-col p-0">
          @for (row of rows(); track row.id) {
            <li
              class="flex flex-wrap items-center justify-between gap-3 border-t border-line2 px-[18px] py-3 first:border-t-0"
            >
              <div class="min-w-0 flex-[1_1_220px]">
                <a
                  class="text-[13px] text-fg underline-offset-2 hover:underline"
                  [routerLink]="[
                    '/orgs',
                    organizationId(),
                    'projects',
                    row.projectId,
                    'environments',
                    row.environmentId,
                    'applications',
                    row.id,
                  ]"
                  >{{ row.name }}</a
                >
                <div class="mt-0.5 text-[11.5px] text-dim">
                  {{ row.projectName }} / {{ row.environmentName }} ·
                  <span class="font-mono">{{ row.repository }} · {{ row.branch }}</span>
                </div>
                @if (problems().get(row.id); as problem) {
                  <div class="mt-1 text-[12px] text-rose" role="alert">{{ problem | t }}</div>
                }
              </div>
              @if (done().has(row.id)) {
                <span class="pill"><sk-icon name="check" />{{ 'Connected again' | t }}</span>
              } @else {
                <button
                  type="button"
                  class="btn btn-sm"
                  [disabled]="busy() !== null"
                  [attr.aria-label]="'Connect {name} again' | t: { name: row.name }"
                  (click)="connect(row)"
                >
                  {{ (busy() === row.id ? 'Connecting…' : 'Connect again') | t }}
                </button>
              }
            </li>
          }
        </ul>
        @if (truncated()) {
          <p class="text-[12px] text-mute2">
            {{ 'Only the first 500 applications are listed.' | t }}
          </p>
        }
      </section>
    }
  `,
})
export class GithubConnections {
  private readonly api = inject(GithubApi);

  readonly organizationId = input.required<string>();
  /** Every application deployed from a repository, each time they are read. */
  readonly listed = output<{ items: readonly RepositoryConnection[]; truncated: boolean }>();

  private readonly connections = signal<readonly RepositoryConnection[]>([]);
  protected readonly rows = computed(() => this.connections().filter((row) => !row.connected));
  protected readonly truncated = signal(false);
  protected readonly unread = signal(false);
  protected readonly busy = signal<string | null>(null);
  /** Connected again on this page: they stay in view, saying so. */
  protected readonly done = signal<ReadonlySet<string>>(new Set());
  protected readonly problems = signal<ReadonlyMap<string, string>>(new Map());
  private revision = 0;
  /** Reads asked for, and the latest one the page around was told of: an older one says nothing. */
  private reads = 0;
  private told = 0;

  constructor() {
    effect(() => {
      this.organizationId();
      untracked(() => {
        this.connections.set([]);
        this.done.set(new Set());
        this.problems.set(new Map());
        void this.load();
      });
    });
  }

  async load(): Promise<void> {
    const revision = ++this.revision;
    const read = ++this.reads;
    try {
      const { items, truncated } = await this.api.connections(this.organizationId());
      if (revision !== this.revision) return;
      this.connections.set(items);
      this.truncated.set(truncated);
      this.unread.set(false);
      this.say(read, { items, truncated });
    } catch {
      if (revision === this.revision) this.unread.set(true);
    }
  }

  /** What changed for the page around: the rows here stay as they are, saying what was done. */
  private async tell(): Promise<void> {
    const organizationId = this.organizationId();
    const read = ++this.reads;
    try {
      const connections = await this.api.connections(organizationId);
      if (organizationId === this.organizationId()) this.say(read, connections);
    } catch {
      // Only counts are late: the next visit reads them again.
    }
  }

  private say(
    read: number,
    connections: { items: readonly RepositoryConnection[]; truncated: boolean },
  ): void {
    if (read < this.told) return;
    this.told = read;
    this.listed.emit(connections);
  }

  protected async connect(row: RepositoryConnection): Promise<void> {
    if (this.busy() !== null) return;
    const revision = this.revision;
    this.busy.set(row.id);
    const problems = new Map(this.problems());
    problems.delete(row.id);
    try {
      await this.api.connectApplication(this.organizationId(), row);
      if (revision === this.revision) {
        this.done.update((done) => new Set(done).add(row.id));
        void this.tell();
      }
    } catch (error: unknown) {
      problems.set(row.id, problemOf(error));
    } finally {
      if (revision === this.revision) this.problems.set(problems);
      this.busy.set(null);
    }
  }
}

function problemOf(error: unknown): string {
  // GitHub did not answer, or the control plane did not.
  if (!(error instanceof IdentityRequestError) || error.status === 503)
    return 'GitHub could not be reached. Try again in a moment.';
  return REFUSALS[error.problem?.code ?? ''] ?? error.message;
}
