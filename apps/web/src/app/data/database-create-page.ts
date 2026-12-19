import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import {
  type AbstractControl,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';

import { IdentityRequestError, type ServerRefusal } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { Brand } from '../ui/brand';
import { I18n, T } from '../ui/i18n';
import { recoverOnEdit } from '../workspace/form-recovery';

import { DatabaseApi } from './database-api';
import { refusalText, SIZES, VERSIONS } from './database-view';

/** As the control plane accepts it: both applications and databases are names on one network. */
const NAME = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const GIB = 2 ** 30;

/** Why a database was not created, in words, by problem code (SPEC 5.4). */
const REFUSALS: Readonly<Record<string, string>> = {
  database_not_placed: 'No server can run this database:',
  agent_upgrade_required: 'No server can run this database:',
  database_name_taken:
    'An application or a database of this environment already has this name. Choose another one.',
  environment_without_address:
    "The name of this environment, or its project's slug, cannot be part of an address: each starts with a letter and has at most 40 lowercase letters, digits and hyphens. Rename it, then create the database.",
};
const NO_SERVER = 'No server runs databases yet: add one first.';

interface Place {
  readonly key: string;
  readonly label: string;
  readonly projectId: string;
  readonly environmentId: string;
}
const required = (control: AbstractControl) => Validators.required(control);
const size = ({ min, max, value }: { min: number; max: number; value: number }) =>
  new FormControl<number | null>(value, [required, Validators.min(min), Validators.max(max)]);

/** Creates a managed database in an environment (ADR 0038). */
@Component({
  selector: 'sk-database-create-page',
  imports: [Brand, Icon, ReactiveFormsModule, RouterLink, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './database-create-page.html',
})
export class DatabaseCreatePage {
  private readonly api = inject(DatabaseApi);
  private readonly router = inject(Router);
  private readonly shell = inject(ShellContext);
  private readonly i18n = inject(I18n);
  protected readonly runner = inject(MutationRunner);
  protected readonly organizationId = computed(() => this.shell.organizationId() ?? '');
  protected readonly versions = VERSIONS;
  protected readonly sizes = SIZES;
  protected readonly why = refusalText;
  private readonly params = toSignal(inject(ActivatedRoute).queryParamMap, { requireSync: true });
  protected readonly places = signal<readonly Place[] | null>(null);
  /** Null for an account that does not see the servers: one is then chosen for it. */
  protected readonly servers = computed(
    () => this.shell.nodes()?.filter((node) => node.status !== 'removed') ?? null,
  );
  protected readonly form = new FormGroup({
    place: new FormControl('', { nonNullable: true, validators: [required] }),
    name: new FormControl('', {
      nonNullable: true,
      validators: [required, Validators.pattern(NAME)],
    }),
    major: new FormControl<(typeof VERSIONS)[number]>(VERSIONS[0], { nonNullable: true }),
    serverId: new FormControl('', { nonNullable: true }),
    cores: size(SIZES.cores),
    memoryGib: size(SIZES.memoryGib),
    diskGib: size(SIZES.diskGib),
  });
  protected readonly refusal = signal<string | null>(null);
  protected readonly refusals = signal<readonly ServerRefusal[]>([]);
  /** The Servers page is where to act on this refusal. */
  protected readonly aboutServers = computed(
    () => this.refusals().length > 0 || this.refusal() === NO_SERVER,
  );

  constructor() {
    recoverOnEdit(this.form, this.runner);
    effect(() => {
      const organizationId = this.organizationId();
      if (organizationId) untracked(() => void this.read(organizationId));
    });
  }

  /** 0.25 in English, 0,25 in French. */
  protected number(value: number): string {
    return value.toLocaleString(this.i18n.language() === 'fr' ? 'fr-FR' : 'en-US', {
      useGrouping: false,
    });
  }

  /** A field someone left with something the control plane would refuse. */
  protected invalid(name: 'name' | 'cores' | 'memoryGib' | 'diskGib'): boolean {
    const control = this.form.controls[name];
    return control.invalid && control.touched;
  }

  protected async create(): Promise<void> {
    this.form.markAllAsTouched();
    const value = this.form.getRawValue();
    const place = this.places()?.find(({ key }) => key === value.place);
    if (this.form.invalid || !place) return;
    this.refusal.set(null);
    this.refusals.set([]);
    const { projectId, environmentId } = place;
    const environment = { organizationId: this.organizationId(), projectId, environmentId };
    const body = {
      name: value.name,
      engine: 'postgresql' as const,
      major: value.major,
      cpuMillis: Math.round((value.cores ?? 0) * 1000),
      memoryBytes: Math.round((value.memoryGib ?? 0) * GIB),
      diskBytes: Math.round((value.diskGib ?? 0) * GIB),
      ...(value.serverId ? { serverId: value.serverId } : {}),
    };
    const outcome = await this.runner.run({ environment, body }, async () => {
      try {
        return await this.api.create(environment, body);
      } catch (error: unknown) {
        const problem = error instanceof IdentityRequestError ? error.problem : undefined;
        const text = problem && REFUSALS[problem.code];
        if (text) {
          this.refusals.set(problem.refusals ?? []);
          const unplaced = problem.code === 'database_not_placed' && !problem.refusals?.length;
          this.refusal.set(unplaced ? NO_SERVER : text);
        }
        throw error;
      }
    });
    if (outcome.ok)
      await this.router.navigate([
        '/orgs',
        environment.organizationId,
        'projects',
        projectId,
        'environments',
        environmentId,
        'databases',
        outcome.value.id,
      ]);
    // Refused before anything was recorded: the form stays, for another try at once.
    else if (this.refusal()) this.runner.reset();
  }

  private async read(organizationId: string): Promise<void> {
    const places = await this.api.places(organizationId).catch(() => []);
    if (organizationId !== this.organizationId()) return;
    this.places.set(
      places.map(({ project, environment }) => ({
        key: `${project.id}/${environment.id}`,
        label: `${project.name} · ${environment.name}`,
        projectId: project.id,
        environmentId: environment.id,
      })),
    );
    const [project, environment] = [this.params().get('project'), this.params().get('environment')];
    const wanted = this.places()?.find(
      ({ key }) => key === `${project ?? ''}/${environment ?? ''}`,
    );
    this.form.controls.place.setValue(wanted?.key ?? this.places()?.at(0)?.key ?? '');
  }
}
