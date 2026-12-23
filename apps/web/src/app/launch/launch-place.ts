import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';

import { ShellContext } from '../shell/shell-context';
import { T } from '../ui/i18n';
import { SELECT_PARTS } from '../ui/select';

import { inputText } from './field-text';
import { slugOf } from './launch-draft';
import { LaunchStore } from './launch-store';

/** In place of an id, in the lists: one to create. */
const NEW = 'new';

/** Where the application goes: an existing project and environment, or new ones. */
@Component({
  selector: 'sk-launch-place',
  imports: [T, ...SELECT_PARTS],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let place = store.place();
    <section class="card px-5 pt-4 pb-4" aria-labelledby="place-title">
      <h2 id="place-title" class="card-title">{{ 'Where it goes' | t }}</h2>
      <div class="mt-3 grid grid-cols-[repeat(auto-fit,minmax(min(100%,230px),1fr))] gap-3.5">
        <div class="flex min-w-0 flex-col gap-1.5">
          <label for="launch-project" class="text-[12px] text-fg3">{{ 'Project' | t }}</label>
          <sk-select
            id="launch-project"
            [value]="place.projectId ?? (mayCreate() ? new : null)"
            [placeholder]="'Choose a project' | t"
            (valueChange)="chooseProject($event)"
          >
            @if (mayCreate()) {
              <sk-option [value]="new" [label]="'A new project' | t" />
            }
            @for (project of shell.projects(); track project.id) {
              <sk-option [value]="project.id" [label]="project.name" />
            }
          </sk-select>
          @if (!place.projectId && mayCreate()) {
            <label for="launch-project-name" class="mt-1.5 text-[12px] text-fg3">{{
              'Its name' | t
            }}</label>
            <input
              id="launch-project-name"
              class="input"
              maxlength="80"
              autocomplete="off"
              [value]="place.projectName"
              [attr.aria-invalid]="slug() ? null : 'true'"
              aria-describedby="launch-project-hint"
              (input)="store.nameProject(inputText($event))"
            />
            <span id="launch-project-hint" class="field-hint mt-0">
              @if (slug(); as identifier) {
                {{ 'Its identifier: {slug}' | t: { slug: identifier } }}
              } @else {
                {{ 'It needs a letter at least.' | t }}
              }
            </span>
          }
        </div>
        <div class="flex min-w-0 flex-col gap-1.5">
          <label for="launch-environment" class="text-[12px] text-fg3">{{
            'Environment' | t
          }}</label>
          <sk-select
            id="launch-environment"
            [value]="place.environmentId ?? (store.environments() ? new : null)"
            [disabled]="!place.projectId || !store.environments()"
            [placeholder]="store.environmentsFailed() ? '' : ('Reading the environments…' | t)"
            (valueChange)="chooseEnvironment($event)"
          >
            @for (environment of store.environments() ?? []; track environment.id) {
              <sk-option [value]="environment.id" [label]="environment.name" />
            }
            <sk-option [value]="new" [label]="'A new environment' | t" />
          </sk-select>
          @if (store.environmentsFailed()) {
            <div class="mt-1.5 flex flex-wrap items-center gap-2" role="alert">
              <span class="text-[12px] text-amber">{{
                'The environments of this project could not be read.' | t
              }}</span>
              <button type="button" class="btn btn-xs" (click)="chooseProject(place.projectId)">
                {{ 'Try again' | t }}
              </button>
            </div>
          }
          @if (!place.environmentId && store.environments()) {
            <label for="launch-environment-name" class="mt-1.5 text-[12px] text-fg3">{{
              'Its name' | t
            }}</label>
            <input
              id="launch-environment-name"
              class="input font-mono"
              maxlength="40"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              [value]="place.environmentName"
              (input)="store.placed({ environmentName: inputText($event) })"
            />
          }
        </div>
      </div>

      @if (!place.environmentId && store.environments()) {
        <div class="mt-4 flex items-start gap-3 border-t border-line2 pt-4">
          <button
            class="toggle mt-px"
            type="button"
            role="switch"
            [attr.aria-checked]="place.deployEachPush"
            [attr.aria-label]="'Deploy each push' | t"
            aria-describedby="launch-push-hint"
            (click)="store.placed({ deployEachPush: !place.deployEachPush })"
          ></button>
          <div class="min-w-0">
            <div class="text-[13px]">{{ 'Deploy each push' | t }}</div>
            <div class="field-hint" id="launch-push-hint">
              {{
                (place.deployEachPush
                  ? 'A push to the branch deploys at once. Everybody who can push there decides what runs.'
                  : 'The environment is protected: a push waits until an administrator deploys it.'
                ) | t
              }}
            </div>
          </div>
        </div>
      }

      @if (writes()) {
        @if (place.projectId) {
          <p class="mt-4 border-t border-line2 pt-4 text-[12.5px] leading-normal text-mute2">
            {{
              (store.writeMode() === 'commit'
                ? 'This project writes to its repositories with a commit on the branch.'
                : 'This project writes to its repositories with a pull request.'
              ) | t
            }}
          </p>
        } @else {
          <fieldset class="m-0 mt-4 min-w-0 border-0 border-t border-line2 p-0 pt-4">
            <legend class="float-left mb-2.5 w-full p-0 text-[13px]">
              {{ 'How Shipkeep writes shipkeep.yml in the repository' | t }}
            </legend>
            <div
              class="clear-left grid grid-cols-[repeat(auto-fit,minmax(min(100%,230px),1fr))] gap-2.5"
            >
              @for (mode of modes; track mode.id) {
                @let chosen = place.writeMode === mode.id;
                <label
                  class="flex min-w-0 cursor-pointer items-start gap-3 rounded-[14px] border p-3.5 transition-[border-color] duration-200 hover:border-[#3A3A40]"
                  [class.border-line]="!chosen"
                  [class.border-[#3A3A42]]="chosen"
                  [class.bg-sel]="chosen"
                >
                  <input
                    type="radio"
                    name="launch-write-mode"
                    class="mt-0.5 shrink-0"
                    [value]="mode.id"
                    [checked]="chosen"
                    (change)="store.placed({ writeMode: mode.id })"
                  />
                  <span class="min-w-0">
                    <span class="block text-[13px] font-medium">{{ mode.title | t }}</span>
                    <span class="mt-1 block text-[12px] leading-normal text-mute2">{{
                      mode.detail | t
                    }}</span>
                  </span>
                </label>
              }
            </div>
          </fieldset>
        }
      }
    </section>
  `,
})
export class LaunchPlaceForm {
  protected readonly store = inject(LaunchStore);
  protected readonly shell = inject(ShellContext);
  /** Whether a shipkeep.yml is to be written at all. */
  readonly writes = input(true);
  protected readonly new = NEW;
  protected readonly inputText = inputText;
  protected readonly modes = [
    {
      id: 'pull_request',
      title: 'A pull request',
      detail: 'It deploys at once. Pushes deploy once you have merged the pull request.',
    },
    {
      id: 'commit',
      title: 'A commit on the branch',
      detail: 'Nothing to merge: the file is on the branch, and the next push deploys.',
    },
  ] as const;
  /** Only owners and administrators create projects (SPEC 7). */
  protected readonly mayCreate = computed(() => this.shell.role() !== 'member');
  protected readonly slug = computed(() => slugOf(this.store.place().projectName));

  protected chooseProject(chosen: unknown): void {
    void this.store.chooseProject(chosen === NEW ? null : String(chosen));
  }

  protected chooseEnvironment(chosen: unknown): void {
    void this.store.chooseEnvironment(chosen === NEW ? null : String(chosen));
  }
}
