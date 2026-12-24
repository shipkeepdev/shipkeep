import {
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { type GithubApp, type GithubRepositories } from '../integrations/github-api';
import { Icon } from '../shell/icon';
import { Count, I18n, T } from '../ui/i18n';
import { ScrollRegion } from '../ui/scroll-region';

import { repositoryKey } from './launch-store';
import { inputText } from './field-text';

/** More than anyone reads: the search finds the others. */
const SHOWN = 50;

/** The repositories the organization's GitHub Apps reach, found by a few letters of their name. */
@Component({
  selector: 'sk-repository-picker',
  imports: [Count, Icon, RouterLink, ScrollRegion, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card overflow-hidden" aria-labelledby="repositories-title">
      <div class="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-4">
        <h2 #title id="repositories-title" class="card-title focus:outline-none" tabindex="-1">
          {{ 'Choose a repository' | t }}
        </h2>
        <div class="relative ml-auto w-full sm:w-[280px]">
          <sk-icon
            name="search"
            class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[15px] text-dim"
          />
          <input
            type="search"
            class="input py-2 pl-9"
            [attr.aria-label]="'Search the repositories' | t"
            [placeholder]="'Search the repositories' | t"
            [value]="search()"
            (input)="search.set(inputText($event))"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
          />
        </div>
      </div>
      <div
        class="max-h-[460px] overflow-y-auto border-t border-line2"
        [skScrollRegion]="i18n.t('Repositories')"
      >
        <ul class="rows m-0 list-none p-0">
          @for (repository of shown(); track repository.id) {
            <li class="row-hover relative flex items-center gap-3.5 px-5 py-3 first:border-t-0">
              <sk-icon
                [name]="repository.private ? 'lock' : 'world'"
                class="shrink-0 text-[16px] text-mute"
              />
              <a
                class="min-w-0 flex-1 font-mono text-[13px] break-words after:absolute after:inset-0"
                [routerLink]="[]"
                [queryParams]="{ repository: key(repository) }"
                queryParamsHandling="merge"
                >{{ repository.fullName }}</a
              >
              <span class="shrink-0 text-[11.5px] text-dim max-sm:sr-only">{{
                (repository.private ? 'private' : 'public') | t
              }}</span>
              <sk-icon name="chevron-right" class="shrink-0 text-[15px] text-dim" />
            </li>
          } @empty {
            <li class="px-5 py-5 text-[13px] text-mute2">
              {{
                (listing().repositories.length
                  ? 'No repository has this name.'
                  : 'The GitHub App reaches no repository yet: install it on the repositories to deploy from.'
                ) | t
              }}
            </li>
          }
        </ul>
      </div>
      <div
        class="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line2 px-5 py-3 text-[12px] text-mute2"
      >
        @if (more(); as n) {
          <span>{{ n | count: '{n} more: search for it.' : '{n} more: search for them.' }}</span>
        }
        @if (listing().truncated) {
          <span>{{ 'Only the first 500 repositories are listed.' | t }}</span>
        }
        <span class="ml-auto"
          >{{ 'One is missing?' | t }}
          @if (app(); as only) {
            <a
              class="text-fg2 underline underline-offset-2 hover:text-fg"
              [href]="only.url + '/installations/new'"
              target="_blank"
              rel="noopener"
              >{{ 'Give the GitHub App access to it' | t }}</a
            >
            ·
          }
          <a
            class="text-fg2 underline underline-offset-2 hover:text-fg"
            [routerLink]="['/orgs', organizationId(), 'integrations']"
            >{{ (app() ? 'Connect another GitHub account' : 'Open the Git sources') | t }}</a
          ></span
        >
      </div>
    </section>
  `,
})
export class RepositoryPicker {
  protected readonly i18n = inject(I18n);
  readonly organizationId = input.required<string>();
  readonly apps = input.required<readonly GithubApp[]>();
  readonly listing = input.required<GithubRepositories>();
  /** The only App: with several, the repository tells nobody which one to give access to it. */
  protected readonly app = computed(() => (this.apps().length === 1 ? this.apps().at(0) : null));
  protected readonly search = signal('');
  protected readonly key = repositoryKey;
  protected readonly inputText = inputText;
  private readonly matching = computed(() => {
    const words = this.search().toLowerCase().split(/\s+/).filter(Boolean);
    return this.listing().repositories.filter(({ fullName }) =>
      words.every((word) => fullName.toLowerCase().includes(word)),
    );
  });
  protected readonly shown = computed(() => this.matching().slice(0, SHOWN));
  protected readonly more = computed(() => this.matching().length - this.shown().length);
  private readonly title = viewChild.required<ElementRef<HTMLElement>>('title');

  focus(): void {
    this.title().nativeElement.focus();
  }
}
