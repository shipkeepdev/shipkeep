import { computed, effect, inject, Injectable, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';
import { filter, map } from 'rxjs';

import { AccessApi, type Member, type OrganizationRole } from '../access/access-api';
import { type FleetNode, FleetApi } from '../fleet/fleet-api';
import { IdentityApi, IdentityRequestError } from '../identity/identity-api';
import { SessionStore } from '../identity/session-store';
import { type Organization, type Project, WorkspaceApi } from '../workspace/workspace-api';

/** A bound on one refresh: past it, the count and names stop at the members read. */
const MEMBER_PAGES = 20;
const ORGANIZATION = /^\/orgs\/([0-9a-f-]{36})(?:[/?#]|$)/;

export interface ShellProject extends Project {
  /** Number of environments, or null while unknown. */
  readonly environments: number | null;
}

/**
 * What the dashboard frame shows: the current organization (read from the URL), the other
 * organizations of the user, projects, servers, members and the user's second factor. All of it
 * belongs to the signed-in account (#679): when the account changes, signed out included, it is
 * cleared, and an answer asked for under the previous one is dropped.
 */
@Injectable({ providedIn: 'root' })
export class ShellContext {
  private readonly api = inject(WorkspaceApi);
  private readonly fleet = inject(FleetApi);
  private readonly access = inject(AccessApi);
  private readonly identity = inject(IdentityApi);
  private readonly router = inject(Router);
  private readonly session = inject(SessionStore);
  private revision = 0;
  /** The account the values below were read for; undefined before the first one. */
  private account: string | null | undefined;
  /** Moves with the account: an answer read for an earlier one is never applied. */
  private generation = 0;
  readonly url = toSignal(
    this.router.events.pipe(
      filter((event) => event instanceof NavigationEnd),
      map(() => this.router.url),
    ),
    { initialValue: this.router.url },
  );
  readonly public = computed(() => this.url().startsWith('/auth/'));
  readonly organizationId = computed(() => ORGANIZATION.exec(this.url())?.at(1) ?? null);
  readonly organization = signal<Organization | null>(null);
  /** The organization in the URL could not be read: missing, or not this account's. */
  readonly refused = signal(false);
  readonly organizations = signal<readonly Organization[]>([]);
  readonly projects = signal<readonly ShellProject[]>([]);
  readonly nodes = signal<readonly FleetNode[] | null>(null);
  readonly members = signal<number | null>(null);
  /** User id → display name, or email without one (#251): names people in audit trails. */
  readonly names = signal<ReadonlyMap<string, string>>(new Map());
  readonly role = signal<OrganizationRole | null>(null);
  /** The organization `role` was read for: it lags the URL until the member list arrives. */
  private readonly roleOrganization = signal<string | null>(null);
  /** The organization `nodes` and `projects` were read for, each only after a read that succeeded. */
  private readonly nodesOrganization = signal<string | null>(null);
  private readonly projectsOrganization = signal<string | null>(null);
  readonly mfa = signal<boolean | null>(null);
  readonly version = signal<string | null>(null);
  /** Agents with a live connection: their server is ready or draining. */
  readonly connected = computed(
    () =>
      this.nodes()?.filter((node) => node.status === 'ready' || node.status === 'draining')
        .length ?? null,
  );

  constructor() {
    // Signing out clears the frame even where no page refreshes it, such as the sign-in page.
    effect(() => {
      const account = this.session.profile()?.userId ?? null;
      untracked(() => {
        this.follow(account);
      });
    });
  }

  /**
   * Makes `account` the one the frame shows: on a change, every value it read for another account
   * goes, and answers still on their way for it are dropped.
   */
  private follow(account: string | null): void {
    if (account === this.account) return;
    this.account = account;
    this.generation++;
    this.revision++;
    this.loaded = false;
    this.organization.set(null);
    this.refused.set(false);
    this.organizations.set([]);
    this.projects.set([]);
    this.nodes.set(null);
    this.members.set(null);
    this.names.set(new Map());
    this.role.set(null);
    this.roleOrganization.set(null);
    this.nodesOrganization.set(null);
    this.projectsOrganization.set(null);
    this.mfa.set(null);
  }

  /** Called on every navigation, so a project created a moment ago appears on the next one. */
  async refresh(): Promise<void> {
    // Before anything else: the effect above may not have run yet after a sign-in.
    this.follow(this.session.profile()?.userId ?? null);
    const revision = ++this.revision;
    const id = this.organizationId();
    const profile = this.session.profile();
    if (!id) {
      this.organization.set(null);
      this.projects.set([]);
      this.nodes.set(null);
      this.members.set(null);
      this.role.set(null);
      this.roleOrganization.set(null);
      this.nodesOrganization.set(null);
      this.projectsOrganization.set(null);
      return;
    }
    const current = () => revision === this.revision;
    void this.loadOnce();
    try {
      const [organization, projects] = await Promise.all([
        this.api.organization(id).catch((error: unknown) => {
          // Only a refused organization earns the message; other failures stay quiet here.
          if (current())
            this.refused.set(
              error instanceof IdentityRequestError && [403, 404].includes(error.status),
            );
          throw error;
        }),
        this.api.projects(id).catch(() => null),
      ]);
      if (!current()) return;
      this.refused.set(false);
      this.organization.set(organization);
      const known = new Map(this.projects().map((project) => [project.id, project.environments]));
      // A failed read shows no project, but says nothing of whether the organization has any.
      this.projects.set(
        (projects ?? []).map((p) => ({ ...p, environments: known.get(p.id) ?? null })),
      );
      this.projectsOrganization.set(projects ? id : null);
      void Promise.all(
        (projects ?? []).map(async (project) => {
          const environments = await this.api.environments(id, project.id).catch(() => null);
          if (!current()) return;
          this.projects.update((all) =>
            all.map((p) =>
              p.id === project.id ? { ...p, environments: environments?.length ?? null } : p,
            ),
          );
        }),
      );
    } catch {
      // The page itself explains a refusal; the frame only stops naming the organization.
      if (!current()) return;
      this.organization.set(null);
      this.projects.set([]);
      this.projectsOrganization.set(null);
    }
    const [nodes, members] = await Promise.all([
      this.fleet.nodes(id).catch(() => null),
      this.allMembers(id).catch(() => null),
    ]);
    if (!current()) return;
    this.nodes.set(nodes);
    this.nodesOrganization.set(nodes ? id : null);
    this.members.set(members ? members.length : null);
    this.names.set(new Map((members ?? []).map((m) => [m.userId, m.displayName ?? m.email])));
    this.role.set(members?.find((m) => m.userId === profile?.userId)?.orgRole ?? null);
    this.roleOrganization.set(id);
  }

  /**
   * Whether this organization has no server or no project yet, or null until both lists were read
   * for it: another organization's lists, or a read that failed, say nothing about this one.
   */
  newIn(organizationId: string): boolean | null {
    const nodes = this.nodes();
    if (
      nodes === null ||
      this.nodesOrganization() !== organizationId ||
      this.projectsOrganization() !== organizationId
    )
      return null;
    return nodes.length === 0 || this.projects().length === 0;
  }

  /** The user's role in this organization, or null until the role read is for that one. */
  roleIn(organizationId: string): OrganizationRole | null {
    return this.roleOrganization() === organizationId ? this.role() : null;
  }

  /** Its projects, or null until they were read for that organization. */
  projectsIn(organizationId: string): readonly ShellProject[] | null {
    return this.projectsOrganization() === organizationId ? this.projects() : null;
  }

  /** Whether the members of this organization were asked for, and answered or not. */
  roleRead(organizationId: string): boolean {
    return this.roleOrganization() === organizationId;
  }

  /** Every member, page after page, so names and the count cover all of them (#251). */
  private async allMembers(organizationId: string): Promise<Member[]> {
    const all: Member[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MEMBER_PAGES; page++) {
      const { items, nextCursor } = await this.access.members(organizationId, cursor);
      all.push(...items);
      if (!nextCursor) return all;
      cursor = nextCursor;
    }
    return all;
  }

  private loaded = false;
  /** Values that change rarely: organizations, second factor and the control plane version. */
  private async loadOnce(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const generation = this.generation;
    const quietly = async <T>(load: () => Promise<T>): Promise<T | null> => {
      try {
        return await load();
      } catch {
        return null;
      }
    };
    const [organizations, mfa, health] = await Promise.all([
      quietly(() => this.api.organizations()),
      quietly(() => this.identity.mfaStatus()),
      quietly(() => this.identity.health()),
    ]);
    // Read for an account that is no longer signed in, or before an invalidation: dropped.
    if (generation !== this.generation) return;
    // A failed read of the account is made again on the next navigation, not kept stale.
    if (!organizations || !mfa) this.loaded = false;
    if (organizations) this.organizations.set(organizations);
    this.mfa.set(mfa?.enabled ?? null);
    this.version.set(health?.version ?? null);
  }

  /** After the organization list or the second factor changed: read again at once. */
  invalidate(): void {
    this.generation++;
    this.loaded = false;
    if (this.account) void this.loadOnce();
  }
}
