import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  type ElementRef,
  inject,
  input,
  untracked,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';

import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { IssueText } from '../ui/config-issue';
import { Count, I18n, T } from '../ui/i18n';

import { inputText } from './field-text';
import { type RepositoryCandidate } from './launch-api';
import { type Question } from './launch-draft';
import { LaunchFindings } from './launch-findings';
import { languageOf } from './launch-language';
import { LaunchPlaceForm } from './launch-place';
import { LaunchStore, type Reading } from './launch-store';
import { LaunchVariables } from './launch-variables';
import { RepositoryPicker } from './repository-picker';

/**
 * One-click deployment (ADR 0039): choose a repository, see what was found, answer what was not,
 * and confirm once. The repository, its branch and its directory are in the page's address, so that
 * the browser's Back and a reload do what they say; the answers stay in this page.
 */
@Component({
  selector: 'sk-launch-page',
  imports: [
    Count,
    Icon,
    IssueText,
    LaunchFindings,
    LaunchPlaceForm,
    LaunchVariables,
    RepositoryPicker,
    RouterLink,
    T,
  ],
  providers: [MutationRunner, LaunchStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './launch-page.html',
})
export class LaunchPage {
  protected readonly store = inject(LaunchStore);
  protected readonly i18n = inject(I18n);
  private readonly shell = inject(ShellContext);
  private readonly router = inject(Router);
  readonly organizationId = input.required<string>();
  private readonly params = toSignal(inject(ActivatedRoute).queryParamMap, { requireSync: true });
  protected readonly inputText = inputText;

  /** What the page's address asks to read. */
  private readonly wanted = computed(
    (): Reading | null => {
      const params = this.params();
      const repository = params.get('repository');
      if (!repository) return null;
      return {
        repository,
        ...(params.get('branch') ? { branch: params.get('branch') ?? '' } : {}),
        ...(params.has('directory') ? { directory: params.get('directory') ?? '' } : {}),
      };
    },
    { equal: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  );
  /** The environment the page before named. */
  private readonly target = computed(
    () => ({
      project: this.params().get('project'),
      environment: this.params().get('environment'),
    }),
    { equal: (a, b) => a.project === b.project && a.environment === b.environment },
  );
  /** A member creates no project: what they may deploy, and where, starts with a place. */
  protected readonly member = computed(() => this.shell.roleIn(this.organizationId()) === 'member');
  /** Reading takes the right to deploy in the place chosen, so a member's place comes first. */
  protected readonly placed = computed(
    () => !this.member() || (!!this.store.place().projectId && this.store.environments() !== null),
  );
  protected readonly nowhere = computed(
    () => this.member() && this.shell.projectsIn(this.organizationId())?.length === 0,
  );
  /** The place, before there is an application to put there. */
  protected readonly placeFirst = computed(
    () =>
      !this.store.deployable() && (this.store.denied() || (this.member() && !this.store.survey())),
  );
  protected readonly unreachable = computed(
    () => this.store.sources() === 'ready' && !!this.wanted() && !this.store.repository(),
  );
  protected readonly branch = computed(
    () =>
      this.store.found()?.branch ?? this.wanted()?.branch ?? this.store.repository()?.defaultBranch,
  );
  /** A choice between the applications found is still to be made, or can be made again. */
  protected readonly several = computed(() => {
    const { candidates = [], leftOut = 0 } = this.store.survey() ?? {};
    return candidates.length + leftOut > 1;
  });
  protected readonly nothing = computed(() => {
    const found = this.store.found();
    return !!found && !found.candidates.length && !this.store.deployable() && !found.proposal;
  });
  /** The directory asked for: the only one there is when none was named. */
  protected readonly directory = computed(
    () => this.store.asked()?.directory ?? this.store.candidate()?.directory,
  );
  /** Another directory can be typed, one that was refused included. */
  protected readonly elsewhere = computed(
    () =>
      !!this.store.survey() ||
      (this.store.reading() === 'failed' && this.store.asked()?.directory !== undefined),
  );
  /** Nothing else is left to do than to type one. */
  protected readonly typing = computed(
    () => this.nothing() || (this.store.reading() === 'failed' && this.elsewhere()),
  );
  /** The language of an application that nothing here can build yet, by its own name. */
  protected readonly unbuilt = computed(() => {
    const proposal = this.store.proposal();
    return proposal && !this.store.deployable()
      ? (languageOf(proposal.language)?.name ?? '')
      : null;
  });
  /** The form that takes a file by its path, in the environment chosen. */
  protected readonly byPath = computed(() => {
    const { projectId, environmentId } = this.store.place();
    return projectId && environmentId
      ? ['/orgs', this.organizationId(), 'projects', projectId, 'environments', environmentId]
      : null;
  });
  private readonly environmentId = computed(() => this.store.place().environmentId);
  /** What one confirmation does, in order. */
  protected readonly steps = computed(() => {
    const { projectId, environmentId } = this.store.place();
    const mode = this.store.writeMode();
    const values = { path: this.store.proposal()?.configPath ?? '', branch: this.branch() ?? '' };
    const place = !projectId
      ? 'Create the project and its environment'
      : !environmentId
        ? 'Create the environment'
        : null;
    const pushes = this.store.pushDeploys();
    return [
      ...(place ? [{ t: place }] : []),
      ...(this.store.configured()
        ? []
        : mode === 'commit'
          ? [{ t: 'Commit {path} to {branch}', values }]
          : [{ t: 'Open a pull request that adds {path}', values }]),
      { t: 'Build that commit and deploy it' },
      this.store.configured() || mode === 'commit'
        ? {
            t: pushes
              ? 'Then deploy each push to {branch}'
              : 'Then hold each push to {branch} for an administrator',
            values,
          }
        : {
            t: pushes
              ? 'Once the pull request is merged, deploy each push to {branch}'
              : 'Once the pull request is merged, hold each push to {branch} for an administrator',
            values,
          },
    ];
  });

  /** The target applied last: what is chosen after it stays. */
  private aimed = '';
  private readonly picker = viewChild(RepositoryPicker);
  private readonly chosen = viewChild<ElementRef<HTMLElement>>('chosen');
  private picking = false;
  private wasChosen = false;

  constructor() {
    effect(() => {
      const organizationId = this.organizationId();
      untracked(() => void this.store.open(organizationId));
    });
    effect(() => {
      const wanted = this.wanted();
      if (this.store.sources() !== 'ready') return;
      const may = this.shell.roleRead(this.organizationId()) && this.placed();
      untracked(() => {
        if (!wanted) this.store.close();
        else if (this.shown(wanted)) return;
        else if (may) void this.store.read(wanted);
        else this.store.ask(wanted);
      });
    });
    // Where a member may not deploy, nothing was read: another place is another try.
    effect(() => {
      const environmentId = this.environmentId();
      untracked(() => {
        if (environmentId && this.store.denied()) this.store.readAgain();
      });
    });
    // The projects arrive with the shell, after the page: the one asked for, or the only choice of a
    // member, who creates none.
    effect(() => {
      const { project, environment } = this.target();
      const known = this.shell.projects().find(({ id }) => id === project);
      const first = known ?? (this.member() ? this.shell.projects().at(0) : undefined);
      // The shell reads its projects again on every navigation: what was chosen since then stays.
      const aim = JSON.stringify([this.organizationId(), project, environment]);
      if (!first || aim === this.aimed) return;
      this.aimed = aim;
      untracked(() => void this.store.chooseProject(first.id, environment ?? undefined));
    });
    // The list a repository was chosen in is gone, and the focus with it: it goes to the choice,
    // and back to the list's title.
    effect(() => {
      const picker = this.picker();
      const chosen = this.chosen();
      if (picker && !this.picking && this.wasChosen) picker.focus();
      if (chosen && this.picking) chosen.nativeElement.focus();
      this.picking = !!picker;
      this.wasChosen = !!chosen;
    });
  }

  /** Read already, at this address: another place changes nothing of what it holds. */
  private shown({ repository, branch, directory }: Reading): boolean {
    const asked = this.store.asked();
    return (
      this.store.reading() === 'read' &&
      asked?.repository === repository &&
      asked.branch === branch &&
      asked.directory === directory
    );
  }

  protected kind(candidate: RepositoryCandidate): string {
    if (candidate.configured) return 'Has a shipkeep.yml';
    if (candidate.dockerfiles.length) return 'Dockerfile';
    return languageOf(candidate.language)?.name ?? '';
  }

  protected say(question: Question): string {
    return question.count
      ? this.i18n.count(question.count.n, question.text, question.count.other)
      : this.i18n.t(question.text);
  }

  /**
   * Another branch or directory of the same repository, kept in the page's address. The one shown
   * is read again.
   */
  protected look(change: { branch?: string; directory?: string }): void {
    const branch = change.branch?.trim();
    const directory = change.directory?.trim().replace(/^(?:\.?\/)+|\/+$/g, '');
    if (
      (branch === undefined || branch === this.branch()) &&
      (directory === undefined || directory === this.store.asked()?.directory)
    ) {
      this.store.readAgain();
      return;
    }
    void this.router.navigate([], {
      queryParams: {
        ...(branch === undefined ? {} : { branch: branch || null, directory: null }),
        ...(directory === undefined ? {} : { directory }),
      },
      queryParamsHandling: 'merge',
    });
  }

  protected async deploy(): Promise<void> {
    const launched = await this.store.launch();
    if (!launched) return;
    // The deployment's own page: its steps and its build output, as they happen. Without one, the
    // application's page says what became of its file.
    await this.router.navigate([
      '/orgs',
      this.organizationId(),
      'projects',
      launched.projectId,
      'environments',
      launched.environmentId,
      'applications',
      launched.application.id,
      ...(launched.deploymentId ? ['deployments', launched.deploymentId] : []),
    ]);
  }
}
