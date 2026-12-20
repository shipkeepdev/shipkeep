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
import { ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';

import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { Brand } from '../ui/brand';
import { T } from '../ui/i18n';
import { recoverOnEdit } from '../workspace/form-recovery';

import { DatabaseApi } from './database-api';
import { DatabaseFields } from './database-fields';
import {
  type CreationRefusal,
  creationRefusal,
  databaseForm,
  type Place,
  requestOf,
} from './database-form';
import { DatabaseRefusal } from './database-refusal';
import { databaseLink } from './database-view';

/** Creates a managed database in an environment (ADR 0038). */
@Component({
  selector: 'sk-database-create-page',
  imports: [Brand, DatabaseFields, DatabaseRefusal, Icon, ReactiveFormsModule, RouterLink, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './database-create-page.html',
})
export class DatabaseCreatePage {
  private readonly api = inject(DatabaseApi);
  private readonly router = inject(Router);
  private readonly shell = inject(ShellContext);
  protected readonly runner = inject(MutationRunner);
  protected readonly organizationId = computed(() => this.shell.organizationId() ?? '');
  private readonly params = toSignal(inject(ActivatedRoute).queryParamMap, { requireSync: true });
  protected readonly places = signal<readonly Place[] | null>(null);
  protected readonly form = databaseForm();
  protected readonly refusal = signal<CreationRefusal | null>(null);

  constructor() {
    recoverOnEdit(this.form, this.runner);
    effect(() => {
      const organizationId = this.organizationId();
      if (organizationId) untracked(() => void this.read(organizationId));
    });
  }

  protected async create(): Promise<void> {
    this.form.markAllAsTouched();
    if (this.form.invalid) return;
    this.refusal.set(null);
    const { place, body } = requestOf(this.form);
    const environment = { organizationId: this.organizationId(), ...place };
    const outcome = await this.runner.run({ environment, body }, async () => {
      try {
        return await this.api.create(environment, { ...body, engine: 'postgresql' });
      } catch (error: unknown) {
        this.refusal.set(creationRefusal(error));
        throw error;
      }
    });
    if (outcome.ok) await this.router.navigate(databaseLink(environment, outcome.value.id));
    // Refused before anything was recorded: the form stays, for another try at once.
    else if (this.refusal()) this.runner.reset();
  }

  private async read(organizationId: string): Promise<void> {
    const places = await this.api.databasePlaces(organizationId).catch(() => []);
    if (organizationId !== this.organizationId()) return;
    this.places.set(places);
    const [project, environment] = [this.params().get('project'), this.params().get('environment')];
    const wanted = places.find(({ key }) => key === `${project ?? ''}/${environment ?? ''}`);
    this.form.controls.place.setValue(wanted?.key ?? places.at(0)?.key ?? '');
  }
}
