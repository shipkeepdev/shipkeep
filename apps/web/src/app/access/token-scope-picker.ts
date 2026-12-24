import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  output,
  signal,
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { type components } from '@shipkeep/api-client';
import { BEARER_GRANTS, type BearerPermission } from '@shipkeep/domain';

import { T } from '../ui/i18n';
import { SELECT_PARTS } from '../ui/select';
import { Collection } from '../workspace/collection';
import {
  type Environment,
  type Organization,
  type Project,
  WorkspaceApi,
} from '../workspace/workspace-api';

type Scope = components['schemas']['ApiScopeDto'];
type Permission = Scope['permission'];
type Level = 'organization' | 'project' | 'environment';
const LEVELS: readonly Level[] = ['organization', 'project', 'environment'];
/** The choice above that gives a token each level's permissions. */
const LEVEL_CHOICE: Readonly<Record<Level, string>> = {
  organization: 'With All projects:',
  project: 'With a project and All environments:',
  environment: 'With an environment:',
};
/** What a new token may do; `project` ties it to that project (SPEC 7). */
export interface TokenGrant {
  readonly scopes: readonly Scope[];
  readonly project?: { readonly organizationId: string; readonly projectId: string };
}
export const PROFILE_ONLY: TokenGrant = { scopes: [{ permission: 'profile.read' }] };

/** The words for each permission a token can be granted (BEARER_GRANTS, #208). */
export const PERMISSION_LABELS: Readonly<Record<BearerPermission, string>> = {
  'organization.read': 'Read the organization',
  'organization.update': 'Change organization settings',
  'project.create': 'Create projects',
  'node.manage': 'Remove servers',
  'audit.read': 'Read and export the audit log',
  'project.read': 'Read projects',
  'project.update': 'Change project settings',
  'environment.create': 'Create environments',
  'environment.read': 'Read environments, applications and deployments',
  'environment.update': 'Change environment settings',
  'deploy.run': 'Change applications and deploy them',
  'secret.write': 'Set and remove secrets',
  'volume.delete': 'Delete volumes and their data',
  'database.delete': 'Delete databases and their data',
};
/** What a permission of a token lets it do, in words. An unknown one keeps its own name. */
export function permissionLabel(permission: string): string {
  if (permission === 'profile.read') return 'Read account profile';
  const labels: Partial<Record<string, string>> = PERMISSION_LABELS;
  return labels[permission] ?? permission;
}
/**
 * Permissions a token can use today, each at the one level the tenant policy accepts it: the API
 * refuses the whole token otherwise, even for an owner. The list lives in the domain, and the
 * API's route matrix test ties it to the bearer routes.
 */
const PERMISSIONS: readonly { permission: Permission; level: Level; label: string }[] =
  BEARER_GRANTS.map((grant) => ({ ...grant, label: PERMISSION_LABELS[grant.permission] }));

/**
 * What a token of a level may read above it, since its work needs it: deploying a repository starts
 * from the ones that the organization connected, and an environment is known by its project's name.
 * Reading only, so that a token never changes more than the level chosen.
 */
const ABOVE: readonly { permission: Permission; level: Level; label: string }[] = [
  { permission: 'project.read', level: 'project', label: 'Read its project' },
  {
    permission: 'organization.read',
    level: 'organization',
    label: 'Read the organization, with the repositories it connected',
  },
];

/**
 * What the tools of `shipkeep mcp` use (ADR 0040): none sets a secret or deletes anything. Only
 * list_servers needs more, `node.manage`, which can also remove a server: it is left out.
 */
const ASSISTANT: ReadonlySet<Permission> = new Set<Permission>([
  'environment.read',
  'deploy.run',
  'project.read',
  'organization.read',
]);

/** Chooses what a new API token may do. Nothing is granted until it is ticked. */
@Component({
  selector: 'sk-token-scope-picker',
  imports: [T, ...SELECT_PARTS],
  changeDetection: ChangeDetectionStrategy.OnPush,
  // The space of the form's other fields: they are its siblings, not this component's.
  host: { class: 'block space-y-5' },
  template: `
    <div>
      <label for="token-organization">{{ 'Access' | t }}</label>
      <sk-select
        id="token-organization"
        [value]="organizationId()"
        (valueChange)="chooseOrganization($event)"
      >
        <sk-option value="" [label]="'Only my account profile' | t" />
        @for (organization of organizations.items(); track organization.id) {
          <sk-option [value]="organization.id" [label]="organization.name" />
        }
      </sk-select>
      @if (organizations.problem(); as problem) {
        <p class="field-error" role="alert">{{ problem | t }}</p>
      }
    </div>
    @if (organizationId()) {
      @if (projects.state() === 'ready') {
        <div>
          <label for="token-project">{{ 'Project' | t }}</label>
          <sk-select id="token-project" [value]="projectId()" (valueChange)="chooseProject($event)">
            <sk-option value="" [label]="'All projects' | t" />
            @for (project of projects.items(); track project.id) {
              <sk-option [value]="project.id" [label]="project.name" />
            }
          </sk-select>
        </div>
      }
      @if (projectId() && environments.state() === 'ready') {
        <div>
          <label for="token-environment">{{ 'Environment' | t }}</label>
          <sk-select
            id="token-environment"
            [value]="environmentId()"
            (valueChange)="chooseEnvironment($event)"
          >
            <sk-option value="" [label]="'All environments' | t" />
            @for (environment of environments.items(); track environment.id) {
              <sk-option [value]="environment.id" [label]="environment.name" />
            }
          </sk-select>
        </div>
      }
      @if (unavailableEnvironment()) {
        <p class="field-error" role="status">
          {{ 'The linked environment is no longer available.' | t }}
        </p>
      }
      <fieldset class="min-w-0">
        <legend>{{ 'Permissions' | t }}</legend>
        <p class="hint mb-2">
          {{
            'What is offered depends on the choice above: deploying and secrets need an environment. A token can never do more than you can.'
              | t
          }}
        </p>
        @if (environmentId()) {
          <div class="mb-3">
            <button
              id="token-assistant"
              class="btn btn-sm"
              type="button"
              aria-describedby="token-assistant-selected"
              (click)="selectForAssistant()"
            >
              {{ 'Select what an AI assistant needs' | t }}
            </button>
            <!-- Always there, so that a screen reader hears it change. -->
            <p id="token-assistant-selected" class="hint" role="status">
              @if (forAssistant()) {
                {{
                  'Selected. For an assistant that only reads, clear “Change applications and deploy them”.'
                    | t
                }}
              } @else if (tiedAway()) {
                {{
                  'Tied to its project, a token cannot read the repositories your organization connected: an assistant then deploys only what runs an image, or exists already.'
                    | t
                }}
              }
            </p>
          </div>
        }
        @for (item of available(); track item.permission) {
          <!-- 24 px from one box to the next: each is its own target. -->
          <div class="flex items-start gap-2.5 py-[3px]">
            <input
              class="check"
              type="checkbox"
              [id]="'token-permission-' + item.permission"
              [checked]="ticked().has(item.permission)"
              (change)="toggle(item.permission)"
            />
            <label class="check-label mb-0" [for]="'token-permission-' + item.permission">{{
              item.label | t
            }}</label>
          </div>
        }
        @if (above().length) {
          <div class="mt-3" id="token-above" role="group" aria-labelledby="token-above-title">
            <p id="token-above-title" class="hint mt-0">
              {{ 'To deploy from a connected repository, or for an AI assistant, add:' | t }}
            </p>
            @for (item of above(); track item.permission) {
              <div class="flex items-start gap-2.5 py-[3px]">
                <input
                  class="check"
                  type="checkbox"
                  [id]="'token-permission-' + item.permission"
                  [checked]="ticked().has(item.permission)"
                  (change)="toggle(item.permission)"
                />
                <label class="check-label mb-0" [for]="'token-permission-' + item.permission">{{
                  item.label | t
                }}</label>
              </div>
            }
          </div>
        }
        <!-- What the other levels offer, and the choice above that gives it. -->
        @if (elsewhere().length) {
          <div class="mt-3 rounded-lg border border-line px-3 py-2.5" id="token-elsewhere">
            <p class="hint mt-0">
              {{ 'A token changes things at one level. Other levels offer:' | t }}
            </p>
            <ul class="m-0 mt-1.5 flex list-none flex-col gap-1.5 p-0 text-[12.5px]">
              @for (group of elsewhere(); track group.level) {
                <li>
                  <span class="text-fg2">{{ group.how | t }}</span>
                  <span class="text-mute">
                    @for (item of group.items; track item.permission; let last = $last) {
                      {{ item.label | t }}{{ last ? '.' : ';' }}
                    }
                  </span>
                </li>
              }
            </ul>
          </div>
        }
      </fieldset>
      @if (projectId()) {
        <div>
          <div class="flex items-start gap-2.5 py-[3px]">
            <input
              id="token-bound"
              class="check"
              type="checkbox"
              aria-describedby="token-bound-hint"
              [checked]="bound()"
              (change)="bound.set(!bound())"
            />
            <label class="check-label mb-0" for="token-bound">{{
              'Tie this token to the project' | t
            }}</label>
          </div>
          <p id="token-bound-hint" class="hint">
            {{
              "Project administrators can then see and revoke it, and it is deleted with the project. You need to manage the project's members to do this."
                | t
            }}
          </p>
        </div>
      }
    } @else {
      <p class="text-sm">{{ 'This token can only read your account profile.' | t }}</p>
    }
  `,
})
export class TokenScopePicker {
  private readonly api = inject(WorkspaceApi);
  private readonly route = inject(ActivatedRoute, { optional: true });
  readonly grantChange = output<TokenGrant>();
  protected readonly organizationId = signal('');
  protected readonly projectId = signal('');
  protected readonly environmentId = signal('');
  protected readonly ticked = signal<ReadonlySet<Permission>>(new Set());
  protected readonly bound = signal(false);
  protected readonly unavailableEnvironment = signal(false);
  private selectionGeneration = 0;
  protected readonly organizations = new Collection<Organization>(() => this.api.organizations());
  protected readonly projects = new Collection<Project>(() =>
    this.api.projects(this.organizationId()),
  );
  protected readonly environments = new Collection<Environment>(() =>
    this.api.environments(this.organizationId(), this.projectId()),
  );
  private readonly level = computed((): Level =>
    this.environmentId() ? 'environment' : this.projectId() ? 'project' : 'organization',
  );
  protected readonly available = computed(() =>
    PERMISSIONS.filter((item) => item.level === this.level()),
  );
  /**
   * Only for an environment, where the work is. A token tied to its project stays inside it: the API
   * refuses it any reading of the organization.
   */
  protected readonly above = computed(() =>
    this.level() === 'environment'
      ? ABOVE.filter((item) => !(this.bound() && item.level === 'organization'))
      : [],
  );
  /**
   * What the other levels would offer, and the choice above that leads there: a token made for a
   * project shows that deploying needs an environment instead (one tester missed it).
   */
  protected readonly elsewhere = computed(() =>
    LEVELS.filter((level) => level !== this.level()).map((level) => ({
      level,
      how: LEVEL_CHOICE[level],
      items: PERMISSIONS.filter(
        (item) =>
          item.level === level &&
          !this.above().some((offered) => offered.permission === item.permission),
      ),
    })),
  );
  /** Whether the token would hold exactly what an assistant needs; tied to its project, it cannot. */
  protected readonly forAssistant = computed(
    () =>
      !this.bound() &&
      this.ticked().size === ASSISTANT.size &&
      [...this.ticked()].every((permission) => ASSISTANT.has(permission)),
  );
  /** Tying the token took away a reading that was chosen: it is said, since its box is gone too. */
  protected readonly tiedAway = computed(
    () => this.bound() && this.ticked().has('organization.read'),
  );
  private readonly grant = computed((): TokenGrant => {
    const organizationId = this.organizationId();
    if (!organizationId) return PROFILE_ONLY;
    const projectId = this.projectId();
    const environmentId = this.environmentId();
    // Each permission names the resource of its own level, and nothing below it.
    const scopes = [...this.available(), ...this.above()]
      .filter((item) => this.ticked().has(item.permission))
      .map(({ permission, level }): Scope => ({
        permission,
        organizationId,
        ...(projectId && level !== 'organization' ? { projectId } : {}),
        ...(environmentId && level === 'environment' ? { environmentId } : {}),
      }));
    return {
      scopes,
      ...(projectId && this.bound() ? { project: { organizationId, projectId } } : {}),
    };
  });

  constructor() {
    const query = this.route?.snapshot.queryParamMap;
    const organizationId = query?.get('organizationId') ?? '';
    const projectId = query?.get('projectId') ?? '';
    const environmentId = query?.get('environmentId') ?? '';
    if (organizationId) {
      this.organizationId.set(organizationId);
      if (projectId) {
        this.projectId.set(projectId);
      }
    }
    void this.organizations.refresh();
    if (this.organizationId()) void this.projects.refresh();
    if (this.organizationId() && this.projectId()) {
      const generation = this.selectionGeneration;
      void this.environments.refresh().then((loaded) => {
        if (
          !environmentId ||
          generation !== this.selectionGeneration ||
          this.organizationId() !== organizationId ||
          this.projectId() !== projectId
        ) {
          return;
        }
        if (loaded && this.environments.items().some((env) => env.id === environmentId)) {
          this.environmentId.set(environmentId);
          this.ticked.set(new Set());
          this.unavailableEnvironment.set(false);
        } else {
          this.environmentId.set('');
          this.ticked.set(new Set());
          this.unavailableEnvironment.set(true);
        }
      });
    }
    effect(() => {
      this.grantChange.emit(this.grant());
    });
  }

  protected chooseOrganization(value: unknown): void {
    ++this.selectionGeneration;
    this.unavailableEnvironment.set(false);
    this.organizationId.set(String(value));
    this.clearProject();
    this.ticked.set(new Set());
    if (this.organizationId()) void this.projects.refresh();
  }
  protected chooseProject(value: unknown): void {
    ++this.selectionGeneration;
    this.unavailableEnvironment.set(false);
    this.clearProject();
    this.ticked.set(new Set());
    this.projectId.set(String(value));
    if (this.projectId()) void this.environments.refresh();
  }
  protected chooseEnvironment(value: unknown): void {
    ++this.selectionGeneration;
    this.unavailableEnvironment.set(false);
    this.environmentId.set(String(value));
  }
  protected toggle(permission: Permission): void {
    this.ticked.update((current) => {
      const next = new Set(current);
      if (!next.delete(permission)) next.add(permission);
      return next;
    });
  }

  /** In place of what was ticked: a token made for an assistant holds nothing it does not use. */
  protected selectForAssistant(): void {
    this.ticked.set(new Set(ASSISTANT));
  }

  private clearProject(): void {
    this.projectId.set('');
    this.environmentId.set('');
    this.bound.set(false);
  }
}
