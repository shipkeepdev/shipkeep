import { DOCUMENT } from '@angular/common';
import { inject, Injectable, untracked } from '@angular/core';
import { type components, createShipkeepClient } from '@shipkeep/api-client';

import {
  browserRequest,
  IDENTITY_FETCH,
  IdentityRequestError,
  requestProblem,
} from '../identity/identity-api';
import { LegalGate } from '../identity/legal-gate';
import { ShownAccount } from '../identity/shown-account';

export type Schema<T extends keyof components['schemas']> = components['schemas'][T];
export type Organization = Schema<'OrganizationDto'>;
export type Project = Schema<'ProjectDto'>;
export type Environment = Schema<'EnvironmentDto'>;
export type RegistryCredentials = Schema<'RegistryCredentialsDto'>;
export type OrganizationMetrics = Schema<'OrganizationMetricsDto'>;
export type OrganizationMetricsRange = '24h' | '7d' | '30d';
export type OrganizationDpa = Schema<'OrganizationDpaDto'>;
export type QuotaUsage = Schema<'QuotaUsageDto'>;
export type OrganizationAllowance = Schema<'OrganizationAllowanceDto'>;
type Result<T> = { data?: T; error?: unknown; response: Response };

/** Session-cookie client for organizations, projects and environments (same origin only). */
@Injectable({ providedIn: 'root' })
export class WorkspaceApi {
  private readonly document = inject(DOCUMENT);
  private readonly send = inject(IDENTITY_FETCH);
  private readonly shown = inject(ShownAccount);
  private readonly legal = inject(LegalGate);
  protected readonly origin = this.document.location.origin;
  /** How long an answer is waited for; undefined for the usual time. */
  protected readonly timeoutMs: number | undefined = undefined;
  protected readonly client = createShipkeepClient({
    baseUrl: this.origin,
    fetch: async (input: Request) => {
      // Before it is sent: a refusal of a request older than the last acceptance raises nothing.
      const generation = this.legal.generation();
      // Untracked: an effect that sends a request must not send it again once the account is known.
      const account = untracked(this.shown.id);
      return this.legal.observe(
        await this.shown.observe(
          await this.send(
            browserRequest(input, this.origin, this.document.cookie, this.timeoutMs, account),
          ),
        ),
        generation,
      );
    },
  });

  /** Requests of the organization over the environments this account reads (ADR 0024). */
  organizationMetrics(
    organizationId: string,
    range: OrganizationMetricsRange,
  ): Promise<OrganizationMetrics> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/metrics', {
        params: { path: { organizationId }, query: { range } },
      }),
    );
  }

  async organizations(): Promise<readonly Organization[]> {
    return (await this.required(() => this.client.GET('/api/v1/organizations'))).items;
  }
  organization(organizationId: string): Promise<Organization> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}', {
        params: { path: { organizationId } },
      }),
    );
  }
  createOrganization(
    body: Schema<'CreateOrganizationDto'>,
    key: string,
  ): Promise<Schema<'OrganizationCreatedDto'>> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations', { body, params: this.mutation(key) }),
    );
  }
  /** The organization's data processing agreement, and whether it accepted the current one. */
  organizationDpa(organizationId: string): Promise<OrganizationDpa> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/dpa', {
        params: { path: { organizationId } },
      }),
    );
  }
  /** An owner accepts the current DPA for the organization (ADR 0037, section 9). */
  async acceptDpa(organizationId: string, version: string): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/dpa/accept', {
        body: { version },
        params: {
          header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' },
          path: { organizationId },
        },
      }),
    );
  }
  updateOrganization(
    organizationId: string,
    body: Schema<'OrganizationSettingsDto'>,
    key: string,
  ): Promise<Organization> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/settings', {
        body,
        params: { ...this.mutation(key), path: { organizationId } },
      }),
    );
  }
  async projects(organizationId: string): Promise<readonly Project[]> {
    return (
      await this.required(() =>
        this.client.GET('/api/v1/organizations/{organizationId}/projects', {
          params: { path: { organizationId } },
        }),
      )
    ).items;
  }
  project(organizationId: string, projectId: string): Promise<Project> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/projects/{projectId}', {
        params: { path: { organizationId, projectId } },
      }),
    );
  }
  createProject(
    organizationId: string,
    body: Schema<'ProjectSettingsDto'>,
    key: string,
  ): Promise<Project> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/projects', {
        body,
        params: { ...this.mutation(key), path: { organizationId } },
      }),
    );
  }
  updateProject(
    organizationId: string,
    projectId: string,
    body: Schema<'ProjectSettingsDto'>,
    key: string,
  ): Promise<Project> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/projects/{projectId}/settings', {
        body,
        params: { ...this.mutation(key), path: { organizationId, projectId } },
      }),
    );
  }
  async environments(organizationId: string, projectId: string): Promise<readonly Environment[]> {
    return (
      await this.required(() =>
        this.client.GET(
          '/api/v1/organizations/{organizationId}/projects/{projectId}/environments',
          {
            params: { path: { organizationId, projectId } },
          },
        ),
      )
    ).items;
  }
  environment(
    organizationId: string,
    projectId: string,
    environmentId: string,
  ): Promise<Environment> {
    return this.required(() =>
      this.client.GET(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}',
        { params: { path: { organizationId, projectId, environmentId } } },
      ),
    );
  }
  createEnvironment(
    organizationId: string,
    projectId: string,
    body: Schema<'EnvironmentSettingsDto'>,
    key: string,
  ): Promise<Environment> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/projects/{projectId}/environments', {
        body,
        params: { ...this.mutation(key), path: { organizationId, projectId } },
      }),
    );
  }

  updateEnvironment(
    organizationId: string,
    projectId: string,
    environmentId: string,
    body: Schema<'EnvironmentSettingsDto'>,
    key: string,
  ): Promise<Environment> {
    return this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/settings',
        {
          body,
          params: { ...this.mutation(key), path: { organizationId, projectId, environmentId } },
        },
      ),
    );
  }

  /** Registry credentials of the organization (ADR 0019). The password is never returned. */
  async registries(organizationId: string): Promise<readonly RegistryCredentials[]> {
    return (
      await this.required(() =>
        this.client.GET('/api/v1/organizations/{organizationId}/registries', {
          params: { path: { organizationId } },
        }),
      )
    ).items;
  }
  /** Stores the credentials of one registry, or replaces them. */
  setRegistry(
    organizationId: string,
    body: Schema<'SetRegistryCredentialsDto'>,
  ): Promise<RegistryCredentials> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/registries', {
        body,
        params: { path: { organizationId } },
      }),
    );
  }
  async removeRegistry(organizationId: string, registryId: string): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/registries/{registryId}/remove', {
        params: { path: { organizationId, registryId } },
      }),
    );
  }

  /** What the organization uses of each quota, and its limits (ADR 0037). */
  async usage(organizationId: string): Promise<readonly QuotaUsage[]> {
    return (
      await this.required(() =>
        this.client.GET('/api/v1/organizations/{organizationId}/usage', {
          params: { path: { organizationId } },
        }),
      )
    ).quotas;
  }
  /** The organizations the signed-in account owns, and how many more it may create. */
  organizationAllowance(): Promise<OrganizationAllowance> {
    return this.required(() => this.client.GET('/api/v1/account/organization-allowance'));
  }

  /** Every environment this account reads, with its project: what lists cross the organization by. */
  async places(
    organizationId: string,
  ): Promise<readonly { readonly project: Project; readonly environment: Environment }[]> {
    const projects = await this.projects(organizationId);
    const perProject = await Promise.all(
      projects.map(async (project) =>
        (await this.environments(organizationId, project.id)).map((environment) => ({
          project,
          environment,
        })),
      ),
    );
    return perProject.flat();
  }

  /** Headers the generated types require; the browser request filter sets the real values. */
  protected mutation(key: string): {
    header: { Origin: string; 'X-Shipkeep-CSRF': string; 'Idempotency-Key': string };
  } {
    return { header: { Origin: this.origin, 'X-Shipkeep-CSRF': '', 'Idempotency-Key': key } };
  }
  protected async required<T>(call: () => Promise<Result<T>>): Promise<T> {
    const data = await this.execute(call);
    if (data === undefined) throw new IdentityRequestError(503);
    return data;
  }
  protected async execute<T>(call: () => Promise<Result<T>>): Promise<T | undefined> {
    try {
      const result = await call();
      if (!result.response.ok) {
        const seconds = Number(result.response.headers.get('retry-after'));
        throw new IdentityRequestError(
          result.response.status,
          Number.isFinite(seconds) ? Math.max(0, Math.min(3600, Math.ceil(seconds))) : 0,
          requestProblem(result.error),
        );
      }
      return result.data;
    } catch (error: unknown) {
      if (error instanceof IdentityRequestError) throw error;
      throw new IdentityRequestError(0);
    }
  }
}
