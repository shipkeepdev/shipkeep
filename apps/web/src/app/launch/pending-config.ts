import { DOCUMENT } from '@angular/common';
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

import { type Application, DeliveryApi, type EnvironmentRef } from '../delivery/delivery-api';
import { IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { PRIVATE_CLIPBOARD } from '../identity/private-clipboard';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';

import { LaunchApi, type PendingConfigFile } from './launch-api';
import { writingAgainRefusal, writingRefusal } from './launch-refusals';

type Outcome = 'writing' | 'refused' | 'open' | 'merged' | 'closed' | 'gone';

/** Its writing ends within seconds: looked at this often until then. */
const WRITING_MS = 3000;

/**
 * An application deployed from a repository whose branch does not hold its shipkeep.yml yet (ADR
 * 0039, section 2): what became of the file, and what is left to do for each push to deploy.
 */
@Component({
  selector: 'sk-pending-config',
  imports: [Icon, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:visibilitychange)': 'lookAgain()' },
  template: `
    @if (outcome(); as state) {
      <section
        class="note flex-wrap items-start"
        [class.note-warn]="warns()"
        [attr.aria-label]="'The shipkeep.yml of this application' | t"
      >
        <sk-icon
          [name]="warns() ? 'alert-triangle' : 'git-pull-request'"
          [class]="warns() ? 'text-amber' : 'text-mute'"
        />
        <div class="flex min-w-[200px] flex-1 flex-col gap-1.5">
          <span role="status">
            @switch (state) {
              @case ('writing') {
                {{ 'Writing {path} on GitHub. This takes a few seconds.' | t: names() }}
              }
              @case ('refused') {
                {{ reason() | t }}
              }
              @case ('open') {
                {{
                  'Merge pull request #{number}, which adds {path} to {branch}: each push to {branch} then deploys, unless the environment is protected.'
                    | t: names()
                }}
              }
              @case ('merged') {
                {{
                  'Pull request #{number} is merged, and GitHub has not announced it to Shipkeep yet.'
                    | t: names()
                }}
              }
              @case ('closed') {
                {{ 'Pull request #{number} was closed without being merged.' | t: names() }}
              }
              @default {
                {{ 'The pull request that adds {path} is no longer on GitHub.' | t: names() }}
              }
            }
          </span>
          @if (warns()) {
            <span class="text-mute2">{{
              'Until {branch} has this file, a push to it deploys nothing. You can also add the file yourself.'
                | t: names()
            }}</span>
          }
          @if (problem(); as problem) {
            <span class="text-rose" role="alert">{{ problem | t }}</span>
          }
          @if (warns() && view()?.text; as text) {
            <details class="group mt-0.5" (toggle)="copied.set(null)">
              <summary
                class="inline-flex cursor-pointer items-center gap-1.5 text-mute2 hover:text-fg"
              >
                <sk-icon
                  name="chevron-right"
                  class="text-[14px] transition-transform group-open:rotate-90 motion-reduce:transition-none"
                />{{ 'See the file' | t }}
              </summary>
              <div class="mt-2 overflow-hidden rounded-[10px] border border-line bg-black">
                <div
                  class="flex flex-wrap items-center justify-between gap-2 border-b border-line2 py-2 pr-2 pl-3.5"
                >
                  <span class="min-w-0 font-mono text-[11.5px] break-all text-mute2">{{
                    names().path
                  }}</span>
                  <span class="flex items-center gap-2.5">
                    <span class="text-[11.5px] text-mute2" role="status">{{
                      copied() ?? '' | t
                    }}</span>
                    <button type="button" class="btn btn-xs" (click)="copy(text)">
                      <sk-icon name="copy" />{{ 'Copy' | t }}
                    </button>
                  </span>
                </div>
                <pre
                  class="m-0 max-h-[320px] overflow-auto px-3.5 py-3 font-mono text-[11.5px] leading-[1.7]"
                  tabindex="0"
                  [attr.aria-label]="names().path"
                  >{{ text }}</pre>
              </div>
            </details>
          }
        </div>
        <div class="flex flex-wrap items-center gap-2">
          @if (url(); as href) {
            <a class="btn btn-xs" [href]="href" target="_blank" rel="noopener"
              ><sk-icon name="external-link" />{{ 'Open on GitHub' | t }}</a
            >
          }
          @if (action(); as label) {
            <button
              type="button"
              class="btn btn-xs"
              [disabled]="runner.busy() || !!runner.cooldown()"
              (click)="write()"
            >
              {{ (runner.busy() ? 'Working…' : label) | t }}
            </button>
          }
        </div>
      </section>
    }
  `,
})
export class PendingConfig {
  private readonly api = inject(LaunchApi);
  private readonly delivery = inject(DeliveryApi);
  private readonly document = inject(DOCUMENT);
  private readonly clipboard = inject(PRIVATE_CLIPBOARD);
  protected readonly runner = inject(MutationRunner);
  readonly environment = input.required<EnvironmentRef>();
  readonly application = input.required<Application>();
  /** The application as it is once its file was written, merged or taken over. */
  readonly changed = output<Application>();
  /** What GitHub says of it now; null until read, and when it cannot be. */
  protected readonly view = signal<PendingConfigFile | null>(null);
  protected readonly copied = signal<string | null>(null);
  #revision = 0;

  private readonly repository = computed(() => this.application().repository);
  /** Another file, state or pull request to look at; the same one is not read again. */
  private readonly subject = computed(
    () => {
      const pending = this.repository()?.pendingFile;
      return pending
        ? {
            environment: this.environment(),
            id: this.application().id,
            state: pending.state,
            url: pending.pullRequestUrl,
          }
        : null;
    },
    { equal: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  );
  protected readonly outcome = computed((): Outcome | null => {
    const pending = this.repository()?.pendingFile;
    if (!pending) return null;
    if (pending.state !== 'proposed') return pending.state === 'writing' ? 'writing' : 'refused';
    const view = this.view();
    // Not read, or not readable: the pull request it opened, as it was recorded.
    if (!view) return 'open';
    return view.pullRequest?.state ?? 'gone';
  });
  protected readonly warns = computed(() =>
    ['refused', 'closed', 'gone'].includes(this.outcome() ?? ''),
  );
  protected readonly reason = computed(() =>
    writingRefusal(this.repository()?.pendingFile?.refusal ?? ''),
  );
  protected readonly problem = computed(() => {
    const problem = this.runner.problem();
    return problem && (writingAgainRefusal(this.runner.problemCode()) ?? problem);
  });
  protected readonly url = computed(() => {
    const url = this.view()?.pullRequest?.url ?? this.repository()?.pendingFile?.pullRequestUrl;
    return this.outcome() === 'gone' ? null : url;
  });
  protected readonly names = computed(() => ({
    path: this.repository()?.configPath ?? '',
    branch: this.repository()?.branch ?? '',
    number: this.view()?.pullRequest?.number ?? numberIn(this.url()),
  }));
  protected readonly action = computed((): string | null => {
    switch (this.outcome()) {
      case 'refused':
        return 'Try again';
      case 'merged':
        return 'Read it now';
      case 'closed':
      case 'gone':
        return 'Open a new pull request';
      default:
        return null;
    }
  });

  constructor() {
    effect((onCleanup) => {
      const subject = this.subject();
      untracked(() => {
        this.#revision++;
        this.view.set(null);
        this.copied.set(null);
        if (subject) void this.read();
      });
      if (subject?.state !== 'writing') return;
      const every = setInterval(() => void this.reload(), WRITING_MS);
      onCleanup(() => {
        clearInterval(every);
      });
    });
  }

  /** Back from GitHub, where the pull request may have been merged or closed. */
  protected lookAgain(): void {
    if (this.document.visibilityState === 'visible' && this.subject()?.state === 'proposed')
      void this.read();
  }

  protected async write(): Promise<void> {
    if (this.runner.restartRequired()) this.runner.reset();
    const environment = this.environment();
    const { id } = this.application();
    const outcome = await this.runner.run(
      { write: id, state: this.subject()?.state, url: this.url() },
      async (key) => {
        try {
          return (await this.api.writeConfigAgain(environment, id, key)).application;
        } catch (error: unknown) {
          // Its branch has the file by now, or another attempt is writing it: not a failure.
          if (settled(error)) return this.delivery.application(environment, id);
          throw error;
        }
      },
    );
    if (!outcome.ok || id !== this.application().id) return;
    this.changed.emit(outcome.value);
  }

  protected async copy(text: string): Promise<void> {
    try {
      await this.clipboard(text);
      this.copied.set('Copied.');
    } catch {
      this.copied.set('Could not copy. Select the text and copy it manually.');
    }
  }

  private async read(): Promise<void> {
    const revision = ++this.#revision;
    try {
      const view = await this.api.pendingConfig(this.environment(), this.application().id);
      if (revision === this.#revision) this.view.set(view);
    } catch (error: unknown) {
      if (revision === this.#revision && settled(error)) await this.reload();
    }
  }

  private async reload(): Promise<void> {
    const revision = this.#revision;
    try {
      const application = await this.delivery.application(
        this.environment(),
        this.application().id,
      );
      if (revision === this.#revision) this.changed.emit(application);
    } catch {
      // The page says what it already knew; the next look may answer.
    }
  }
}

/** What the page shows is over: the application says what came after. */
function settled(error: unknown): boolean {
  return (
    error instanceof IdentityRequestError &&
    (error.problem?.code === 'repository_config_present' ||
      error.problem?.code === 'repository_config_being_written')
  );
}

function numberIn(url: string | null | undefined): string {
  return /\/pull\/(\d+)$/.exec(url ?? '')?.[1] ?? '';
}
