import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import { T } from '../ui/i18n';

import { type GithubRepository } from './github-api';

/** Repositories the organization's GitHub App reaches, as GitHub answered. */
@Component({
  selector: 'sk-github-repository-list',
  imports: [T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ul class="card m-0 flex list-none flex-col p-0">
      @for (r of repositories(); track r.id) {
        <li
          class="flex flex-wrap items-center justify-between gap-3 border-t border-line2 px-[18px] py-3 first:border-t-0"
        >
          <div class="min-w-0">
            <div class="truncate font-mono text-[12.5px] text-fg">{{ r.fullName }}</div>
            <div class="mt-0.5 text-[11.5px] text-dim">
              {{ 'default branch {branch}' | t: { branch: r.defaultBranch } }}
            </div>
          </div>
          <span class="pill text-[11.5px]">{{ (r.private ? 'private' : 'public') | t }}</span>
        </li>
      }
    </ul>
    @if (truncated()) {
      <p class="mt-2 text-[12px] text-mute2">
        {{ 'Only the first 500 repositories are listed.' | t }}
      </p>
    }
  `,
})
export class GithubRepositoryList {
  readonly repositories = input.required<readonly GithubRepository[]>();
  readonly truncated = input(false);
}
