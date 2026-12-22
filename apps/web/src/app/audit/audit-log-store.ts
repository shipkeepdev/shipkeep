import { inject, Injectable, signal } from '@angular/core';

import { IdentityRequestError } from '../identity/identity-api';

import { AuditApi, type AuditEvent, type AuditExport, type AuditQuery } from './audit-api';

const message = (error: unknown, fallback: string): string =>
  error instanceof IdentityRequestError ? error.message : fallback;

/**
 * One organization's audit events, one page at a time: the applied filters, the page shown, the
 * way back to newer pages, and the export.
 */
@Injectable()
export class AuditLogStore {
  private readonly api = inject(AuditApi);
  private readonly loaded = signal<readonly AuditEvent[]>([]);
  private readonly cursor = signal<string | null>(null);
  /** The cursor each page shown so far was read from, the first page's being null. */
  private readonly cursors = signal<readonly (string | null)[]>([null]);
  private readonly status = signal<'loading' | 'ready' | 'failed'>('loading');
  private readonly failure = signal<string | null>(null);
  private readonly applied = signal<AuditQuery>({});
  private readonly extending = signal(false);
  private readonly exportFailure = signal<string | null>(null);
  private readonly exportRunning = signal(false);
  private organizationId = '';
  /** Answers to a previous organization or filter set are dropped when they arrive. */
  private revision = 0;

  readonly events = this.loaded.asReadonly();
  readonly state = this.status.asReadonly();
  readonly problem = this.failure.asReadonly();
  readonly query = this.applied.asReadonly();
  /** A page is being read, older or newer: the buttons wait for it. */
  readonly turning = this.extending.asReadonly();
  readonly exporting = this.exportRunning.asReadonly();
  readonly exportProblem = this.exportFailure.asReadonly();
  readonly hasOlder = (): boolean => this.cursor() !== null;
  readonly hasNewer = (): boolean => this.cursors().length > 1;
  /** The page shown, counted from 1 for the newest. */
  readonly page = (): number => this.cursors().length;

  async open(organizationId: string, query: AuditQuery): Promise<void> {
    const revision = ++this.revision;
    this.organizationId = organizationId;
    this.applied.set(query);
    this.cursors.set([null]);
    this.status.set('loading');
    this.extending.set(false);
    this.exportFailure.set(null);
    try {
      const page = await this.api.page(organizationId, query);
      if (revision !== this.revision) return;
      this.loaded.set(page.items);
      this.cursor.set(page.nextCursor);
      this.failure.set(null);
      this.status.set('ready');
    } catch (error: unknown) {
      if (revision !== this.revision) return;
      this.loaded.set([]);
      this.cursor.set(null);
      this.failure.set(message(error, 'The audit log could not be loaded.'));
      this.status.set('failed');
    }
  }

  /** The next page back in time. A failure keeps the page shown, and the button to try again. */
  async older(): Promise<void> {
    const cursor = this.cursor();
    if (cursor === null) return;
    await this.turn([...this.cursors(), cursor]);
  }

  /** The page before, toward the newest events. */
  async newer(): Promise<void> {
    if (!this.hasNewer()) return;
    await this.turn(this.cursors().slice(0, -1));
  }

  private async turn(cursors: readonly (string | null)[]): Promise<void> {
    if (this.extending()) return;
    const revision = this.revision;
    const cursor = cursors.at(-1) ?? null;
    this.extending.set(true);
    this.failure.set(null);
    try {
      const page = await this.api.page(this.organizationId, this.applied(), cursor ?? undefined);
      if (revision !== this.revision) return;
      this.loaded.set(page.items);
      this.cursor.set(page.nextCursor);
      this.cursors.set(cursors);
    } catch (error: unknown) {
      if (revision !== this.revision) return;
      this.failure.set(message(error, 'This page of events could not be loaded.'));
    } finally {
      if (revision === this.revision) this.extending.set(false);
    }
  }

  /** Exports what the applied filters select, not what is typed but not yet applied. */
  async export(query: AuditQuery = this.applied()): Promise<AuditExport | null> {
    this.exportRunning.set(true);
    this.exportFailure.set(null);
    try {
      return await this.api.export(this.organizationId, query);
    } catch (error: unknown) {
      this.exportFailure.set(message(error, 'The audit log could not be exported.'));
      return null;
    } finally {
      this.exportRunning.set(false);
    }
  }
}
