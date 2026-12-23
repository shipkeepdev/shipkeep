import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';

import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { RouterLink } from '@angular/router';

import { Brand } from '../ui/brand';
import { Count, T } from '../ui/i18n';
import { SELECT_PARTS } from '../ui/select';

import { inputText } from './field-text';
import { addressOutlook } from './launch-address';
import { type RepositoryProposal } from './launch-api';
import { type DraftVolume, portOf } from './launch-draft';
import { languageOf } from './launch-language';
import { LaunchStore } from './launch-store';

/** What was read of a repository that has no shipkeep.yml, and the answers to what was not. */
@Component({
  selector: 'sk-launch-findings',
  imports: [Brand, Count, Icon, RouterLink, T, ...SELECT_PARTS],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let draft = store.draft();
    <section class="card px-5 pt-4 pb-1.5" aria-labelledby="findings-title">
      <h2 id="findings-title" class="card-title">{{ 'The application' | t }}</h2>
      <div class="mt-1.5">
        <div class="field-row">
          <label class="field-label" for="launch-name">{{ 'Name' | t }}</label>
          <input
            id="launch-name"
            class="input font-mono"
            maxlength="40"
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
            [value]="draft.name"
            [attr.aria-invalid]="draft.name && asks('name') ? 'true' : null"
            (input)="store.answer({ name: inputText($event) })"
          />
        </div>

        <div class="field-row">
          @if (dockerfiles().length > 1) {
            <div>
              <label class="field-label block" for="launch-dockerfile">{{ 'Build' | t }}</label>
              <div class="field-hint">
                {{ 'This directory has several Dockerfiles.' | t }}
              </div>
            </div>
            <sk-select
              id="launch-dockerfile"
              mono
              [placeholder]="'Choose its Dockerfile' | t"
              [value]="proposal().build?.dockerfile ?? null"
              [ariaInvalid]="asks('build')"
              (valueChange)="chooseDockerfile($event)"
            >
              @for (dockerfile of dockerfiles(); track dockerfile) {
                <sk-option [value]="dockerfile" [label]="dockerfile" />
              }
            </sk-select>
          } @else {
            <div class="field-label">{{ 'Build' | t }}</div>
            <div class="flex min-w-0 items-center gap-2.5 text-[13px]">
              @if (proposal().build?.type === 'dockerfile') {
                <sk-brand name="docker" class="size-4 shrink-0 text-fg2" />
                <span class="min-w-0"
                  >{{ 'From its Dockerfile' | t }}
                  <span class="font-mono text-[12px] break-words text-mute2">{{
                    dockerfilePath()
                  }}</span></span
                >
              } @else {
                @if (language(); as spoken) {
                  @if (spoken.brand; as brand) {
                    <sk-brand [name]="brand" class="size-4 shrink-0 text-fg2" />
                  } @else {
                    <sk-icon name="package" class="shrink-0 text-[16px] text-fg2" />
                  }
                  <span>{{
                    '{language}, built without a Dockerfile by Railpack'
                      | t: { language: spoken.name }
                  }}</span>
                }
              }
            </div>
          }
        </div>

        <div class="field-row items-start">
          <div>
            <label class="field-label block" for="launch-port">{{ 'Port' | t }}</label>
            <div class="field-hint" id="launch-port-hint">{{ portHint() | t }}</div>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <input
              id="launch-port"
              class="input w-[110px] font-mono"
              inputmode="numeric"
              maxlength="5"
              autocomplete="off"
              placeholder="8080"
              [value]="draft.port"
              [attr.aria-invalid]="draft.port && asks('port') ? 'true' : null"
              aria-describedby="launch-port-hint"
              (input)="store.answer({ port: inputText($event) })"
            />
            @if (proposal().ports.length > 1) {
              <div class="seg" role="group" [attr.aria-label]="'Ports found' | t">
                @for (port of proposal().ports; track port) {
                  <button
                    type="button"
                    class="font-mono"
                    [attr.aria-pressed]="port === chosenPort()"
                    (click)="store.answer({ port: port + '' })"
                  >
                    {{ port }}
                  </button>
                }
              </div>
            }
          </div>
        </div>

        @if (proposal().commandUnknown) {
          <div class="field-row items-start">
            <div>
              <label class="field-label block" for="launch-command">{{
                'Start command' | t
              }}</label>
              <div class="field-hint" id="launch-command-hint">
                {{
                  'Nothing in the repository says how it starts. No shell reads it: quote an argument that has a space'
                    | t
                }}
              </div>
            </div>
            <input
              id="launch-command"
              class="input font-mono"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              [placeholder]="commandExample()"
              [value]="draft.command"
              [attr.aria-invalid]="draft.command && asks('command') ? 'true' : null"
              aria-describedby="launch-command-hint"
              (input)="store.answer({ command: inputText($event) })"
            />
          </div>
        }

        <div class="field-row items-start">
          <div>
            <div class="field-label">{{ 'Public address' | t }}</div>
            <div class="field-hint" id="launch-address-hint">
              {{ 'Without one, only the other applications of its environment reach it' | t }}
            </div>
          </div>
          <div class="flex min-w-0 items-start gap-3">
            <button
              class="toggle mt-px"
              type="button"
              role="switch"
              [attr.aria-checked]="draft.published"
              [attr.aria-label]="'Public address' | t"
              aria-describedby="launch-address-hint"
              (click)="store.answer({ published: !draft.published })"
            ></button>
            @if (draft.published) {
              @let outlook = address();
              <p
                class="min-w-0 text-[12.5px] leading-normal"
                [class]="
                  outlook.kind === 'https' || outlook.kind === 'unknown'
                    ? 'text-mute2'
                    : 'text-amber'
                "
              >
                {{ outlook.text.t | t: outlook.text.values }}
                @if (outlook.server; as server) {
                  <a
                    class="whitespace-nowrap text-fg2 underline underline-offset-2 hover:text-fg"
                    [routerLink]="['/orgs', organizationId(), 'servers', server.id]"
                    >{{ 'Open {name}' | t: { name: server.name } }}</a
                  >
                } @else if (outlook.kind === 'no-server') {
                  <a
                    class="whitespace-nowrap text-fg2 underline underline-offset-2 hover:text-fg"
                    [routerLink]="['/orgs', organizationId(), 'servers']"
                    >{{ 'Servers' | t }}</a
                  >
                }
              </p>
            }
          </div>
        </div>

        @if (draft.volumes.length) {
          <div class="field-row items-start">
            <div>
              <div class="field-label" id="launch-volumes">{{ 'Data it keeps' | t }}</div>
              <div class="field-hint">
                {{
                  'Its Dockerfile keeps files there. In a volume, they outlive each deployment, which then stops the application for a moment'
                    | t
                }}
              </div>
            </div>
            <ul class="m-0 flex list-none flex-col gap-2.5 p-0" aria-labelledby="launch-volumes">
              @for (volume of draft.volumes; track volume.path) {
                <li class="flex min-w-0 items-center gap-3 text-[13px]">
                  <button
                    class="toggle"
                    type="button"
                    role="switch"
                    [attr.aria-checked]="volume.kept"
                    [attr.aria-label]="'Keep {path} in a volume' | t: { path: volume.path }"
                    (click)="keep(volume)"
                  ></button>
                  <span class="min-w-0 font-mono text-[12.5px] break-words">{{ volume.path }}</span>
                  <span class="text-[12px] text-dim">{{
                    (volume.kept ? 'in a volume' : 'lost at each deployment') | t
                  }}</span>
                </li>
              }
            </ul>
          </div>
        }
      </div>
      @if (proposal().leftOut; as n) {
        <p class="border-t border-line2 py-3 text-[12px] text-mute2">
          {{
            n
              | count
                : '{n} name or path that shipkeep.yml cannot hold was left out.'
                : '{n} names or paths that shipkeep.yml cannot hold were left out.'
          }}
        </p>
      }
    </section>
  `,
})
export class LaunchFindings {
  protected readonly store = inject(LaunchStore);
  private readonly shell = inject(ShellContext);
  readonly proposal = input.required<RepositoryProposal>();
  readonly organizationId = input.required<string>();
  protected readonly inputText = inputText;
  protected readonly dockerfiles = computed(() => this.store.candidate()?.dockerfiles ?? []);
  protected readonly dockerfilePath = computed(() => {
    const { context, dockerfile } = this.proposal().build ?? {};
    return [context, dockerfile ?? 'Dockerfile'].filter(Boolean).join('/');
  });
  protected readonly language = computed(() => languageOf(this.proposal().language));
  protected readonly address = computed(() => addressOutlook(this.shell.nodes()));
  protected readonly chosenPort = computed(() => portOf(this.store.draft().port));
  protected readonly portHint = computed(() => {
    const { ports, build, portVariable } = this.proposal();
    if (ports.length > 1) return 'Its Dockerfile names several: choose the one visitors reach';
    if (!ports.length) return 'Its Dockerfile names none: the one it listens on, in its container';
    if (build?.type === 'dockerfile') return 'From EXPOSE in its Dockerfile';
    return portVariable
      ? 'The usual one of its language, given to it in PORT'
      : 'The one its server listens on';
  });
  protected readonly commandExample = computed(() =>
    this.proposal().language === 'python' ? 'python -m app' : 'node server.js',
  );

  protected asks(about: 'name' | 'port' | 'command' | 'build'): boolean {
    return this.store.questions().some((question) => question.about === about);
  }

  protected chooseDockerfile(dockerfile: unknown): void {
    if (typeof dockerfile === 'string') this.store.chooseDockerfile(dockerfile);
  }

  protected keep(volume: DraftVolume): void {
    this.store.answer({
      volumes: this.store
        .draft()
        .volumes.map((one) => (one.path === volume.path ? { ...one, kept: !one.kept } : one)),
    });
  }
}
