import { computed, inject, Injectable, signal } from '@angular/core';
import { parseShipkeepConfig, type ShipkeepConfig } from '@shipkeep/config-schema';

import { configYaml } from './config-diff';
import {
  applyEdits,
  changedFields,
  type ConfigField,
  editIssues,
  type Edits,
  type FieldIssue,
  type FieldValue,
  type PlacedField,
  placeIssue,
  sectionFields,
} from './config-form';
import { ConfigurationEditorStore } from './configuration-editor-store';
import { type Application, type EnvironmentRef } from './delivery-api';
import { type ShownLine } from './diff-view';
import { RepositoryConfigStore } from './repository-config-store';

/**
 * One draft for the forms of every section: its changes are reviewed and saved together, and so
 * deployed once. It hands the whole document to the editor of shipkeep.yml that the application has,
 * which already reviews, saves or writes it, and tells a conflict. Component-scoped.
 */
@Injectable()
export class ConfigFormsStore {
  private readonly image = inject(ConfigurationEditorStore);
  private readonly git = inject(RepositoryConfigStore);
  readonly runner = this.image.runner;
  private readonly application = signal<Application | null>(null);
  private readonly edits = signal<Edits>(new Map());
  private readonly refused = signal<readonly FieldIssue[]>([]);
  readonly editing = signal(false);
  /** Saving or loading again takes several requests: no change is taken until the last one. */
  private readonly working = signal(false);
  readonly busy = computed(() => this.working() || this.runner.busy());

  readonly repository = computed(() => this.application()?.repository ?? null);
  private readonly editor = computed(() => (this.repository() ? this.git : this.image));
  /** What the forms start from: the repository's file for a Git application, or null without one. */
  readonly base = computed((): ShipkeepConfig | null => {
    if (!this.editing()) return null;
    if (!this.repository())
      return (this.image.current()?.config as ShipkeepConfig | undefined) ?? null;
    const file = this.git.file();
    const parsed = file?.valid ? parseShipkeepConfig(file.text) : null;
    return parsed?.ok ? parsed.config : null;
  });
  /** The repository's file is read, and no form can start from it. */
  readonly invalid = computed(() => !!this.repository() && !!this.git.file() && !this.base());
  readonly unread = computed(() => !!this.repository() && this.git.unread());
  private readonly next = computed(() => {
    const base = this.base();
    return base && applyEdits(base, this.edits());
  });
  private readonly changed = computed((): readonly PlacedField[] => {
    const base = this.base();
    return base ? changedFields(base, this.edits()) : [];
  });
  /** How many values changed, those of a health check turned off not counted. */
  readonly changes = computed(() => this.changed().length);
  readonly conflict = computed(() => this.editor().conflict());
  readonly notice = computed(() => this.editor().notice());
  /**
   * The latest version was read after a conflict: the changes are on it, and to review again. The
   * ones listed are not: that version no longer has what they were for.
   */
  readonly reloaded = signal<readonly PlacedField[] | null>(null);
  readonly written = this.git.written;
  readonly preview = this.git.preview;
  readonly issues = computed((): readonly FieldIssue[] => {
    const next = this.next();
    if (!next) return [];
    return [
      ...this.refused(),
      ...this.editor()
        .issues()
        .map((issue) => placeIssue(issue, next)),
    ];
  });
  /** The exact lines that saving changes, once reviewed. */
  readonly lines = computed((): readonly ShownLine[] =>
    this.repository() ? (this.git.preview()?.diff ?? []) : this.image.diff(),
  );

  fields(section: string): readonly ConfigField[] {
    const next = this.next();
    return next ? sectionFields(section, next) : [];
  }

  value(field: ConfigField): FieldValue {
    const base = this.base();
    return this.edits().get(field.path) ?? (base ? field.read(base) : '');
  }

  start(environment: EnvironmentRef, application: Application): void {
    this.application.set(application);
    this.edits.set(new Map());
    this.refused.set([]);
    this.reloaded.set(null);
    this.editing.set(true);
    if (application.repository) void this.git.open(environment, application);
    else this.image.open(environment, application);
  }

  /** Leaves the forms: what was not saved is dropped. */
  stop(): void {
    this.editing.set(false);
    this.edits.set(new Map());
    this.refused.set([]);
  }

  set(field: ConfigField, value: FieldValue): void {
    if (this.busy()) return;
    this.edits.update((edits) => new Map(edits).set(field.path, value));
    this.refused.set([]);
    this.reloaded.set(null);
    this.handOver();
  }

  async review(): Promise<void> {
    const next = this.next();
    if (!next || this.busy() || this.conflict()) return;
    this.reloaded.set(null);
    this.handOver();
    this.refused.set(editIssues(next, this.edits()).map((issue) => placeIssue(issue, next)));
    if (this.refused().length) return;
    await this.editor().review();
  }

  /** Saves what was reviewed; the application as it is then, or null when nothing was saved here. */
  async save(): Promise<Application | null> {
    if (this.busy()) return null;
    if (this.repository()) {
      // Written, then read again: a change made in between would be dropped with the others.
      await this.work(() => this.git.write());
      if (this.git.written()) this.stop();
      return null;
    }
    const before = this.image.current();
    await this.image.save();
    const after = this.image.current();
    if (!after || after === before) return null;
    this.stop();
    return after;
  }

  /** Back to the forms from a review, everything still in them. */
  back(): void {
    if (!this.busy()) this.handOver();
  }

  /** After a conflict: the latest version, with the same changes on it. */
  async reload(): Promise<void> {
    if (this.busy()) return;
    const kept = this.changed();
    // What was put back as it was is no change: the latest version's own value stays.
    const paths = new Set(kept.map(({ field }) => field.path));
    if (this.base())
      this.edits.update((edits) => new Map([...edits].filter(([path]) => paths.has(path))));
    await this.work(() => this.editor().reload());
    const next = this.next();
    if (!next || this.conflict() || this.unread()) return;
    this.handOver();
    this.reloaded.set(
      kept.filter(({ section, field }) => !sectionFields(section, next).includes(field)),
    );
  }

  /** After a failed read. That of a conflict's latest version goes on as `reload` does. */
  readAgain(): void {
    void (this.conflict() ? this.reload() : this.git.load(true));
  }

  private async work(steps: () => Promise<void>): Promise<void> {
    this.working.set(true);
    try {
      await steps();
    } finally {
      this.working.set(false);
    }
  }

  /** The editor's draft is the document the forms make: a change to them drops its review. */
  private handOver(): void {
    const next = this.next();
    if (next) this.editor().edit(configYaml(next));
  }
}
