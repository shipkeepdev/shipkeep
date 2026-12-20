import { Injectable } from '@angular/core';

import { type Schema, WorkspaceApi } from '../workspace/workspace-api';

export type Member = Schema<'MemberViewDto'>;
export type Binding = Schema<'BindingViewDto'>;
export type OrganizationRole = Member['orgRole'];
export type ResourceRole = Binding['role'];
export type Proof = Schema<'ReauthenticateMfaDto'>;
export type ProjectToken = Schema<'ProjectApiTokenDto'>;
export type OrganizationDeletion = Schema<'OrganizationDeletionDto'>;
/** A project, or one of its environments when `environmentId` is set. */
export interface BindingScope {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId?: string;
}

/** Who can do what: organization members and project or environment roles (SPEC 7). */
@Injectable({ providedIn: 'root' })
export class AccessApi extends WorkspaceApi {
  members(organizationId: string, cursor?: string): Promise<Schema<'MemberPageDto'>> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/members', {
        params: { path: { organizationId }, query: cursor ? { cursor } : {} },
      }),
    );
  }
  async addMember(
    organizationId: string,
    body: Schema<'AddMemberDto'>,
    key: string,
  ): Promise<void> {
    await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/members', {
        body,
        params: { ...this.mutation(key), path: { organizationId } },
      }),
    );
  }
  async changeRole(
    organizationId: string,
    membershipId: string,
    body: Schema<'MemberRoleDto'>,
    key: string,
  ): Promise<void> {
    await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/members/{membershipId}/role', {
        body,
        params: { ...this.mutation(key), path: { organizationId, membershipId } },
      }),
    );
  }
  async removeMember(
    organizationId: string,
    membershipId: string,
    body: Proof,
    key: string,
  ): Promise<void> {
    await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/members/{membershipId}/remove', {
        body,
        params: { ...this.mutation(key), path: { organizationId, membershipId } },
      }),
    );
  }
  /** The admin `membershipId` becomes an owner and the caller an admin (issue #255). */
  async transferOwnership(
    organizationId: string,
    membershipId: string,
    body: Proof,
    key: string,
  ): Promise<void> {
    await this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/members/{membershipId}/transfer-ownership',
        { body, params: { ...this.mutation(key), path: { organizationId, membershipId } } },
      ),
    );
  }
  /** Whether the organization is being deleted, and when it is purged (ADR 0037, section 8). */
  organizationDeletion(organizationId: string): Promise<OrganizationDeletion> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/deletion', {
        params: { path: { organizationId } },
      }),
    );
  }
  /**
   * Asks for the organization's deletion: a confirmation for the slug typed, issued and spent at
   * once with the password and code. Answers when it is purged.
   */
  async deleteOrganization(organizationId: string, slug: string, proof: Proof): Promise<string> {
    const header = { Origin: this.origin, 'X-Shipkeep-CSRF': '' };
    const { token } = await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
        body: { action: 'organization.delete', target: organizationId, name: slug },
        params: { path: { organizationId }, header },
      }),
    );
    return (
      await this.required(() =>
        this.client.POST('/api/v1/organizations/{organizationId}/delete', {
          body: { ...proof, confirmation: token },
          params: { path: { organizationId }, header },
        }),
      )
    ).purgeAt;
  }
  /** The organization's data as JSON Lines (#710): owners only, one export an hour. */
  exportOrganization(organizationId: string, proof: Proof): Promise<string> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/export', {
        body: proof,
        params: {
          path: { organizationId },
          header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' },
        },
        parseAs: 'text',
      }),
    );
  }
  /** Cancels the organization's deletion before its purge is due. */
  async cancelOrganizationDeletion(organizationId: string, proof: Proof): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/deletion/cancel', {
        body: proof,
        params: {
          path: { organizationId },
          header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' },
        },
      }),
    );
  }
  projectTokens(
    organizationId: string,
    projectId: string,
    cursor?: string,
  ): Promise<Schema<'ProjectApiTokenPageDto'>> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/projects/{projectId}/api-tokens', {
        params: { path: { organizationId, projectId }, query: cursor ? { cursor } : {} },
      }),
    );
  }
  async revokeProjectToken(
    organizationId: string,
    projectId: string,
    id: string,
    body: Proof,
    key: string,
  ): Promise<void> {
    await this.execute(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/api-tokens/{id}/revoke',
        { body, params: { ...this.mutation(key), path: { organizationId, projectId, id } } },
      ),
    );
  }
  bindings(scope: BindingScope, cursor?: string): Promise<Schema<'BindingPageDto'>> {
    const { organizationId, projectId, environmentId } = scope;
    const query = cursor ? { cursor } : {};
    return this.required(() =>
      environmentId
        ? this.client.GET(
            '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/bindings',
            { params: { path: { organizationId, projectId, environmentId }, query } },
          )
        : this.client.GET('/api/v1/organizations/{organizationId}/projects/{projectId}/bindings', {
            params: { path: { organizationId, projectId }, query },
          }),
    );
  }
  /**
   * Whether this person administers an environment: those who may delete its databases and their
   * backups are those who manage its members, and only they read who has a role in it (SPEC 7).
   */
  administers(scope: BindingScope): Promise<boolean> {
    return this.bindings(scope).then(
      () => true,
      () => false,
    );
  }
  async assignBinding(
    scope: BindingScope,
    body: Schema<'AssignBindingDto'>,
    key: string,
  ): Promise<void> {
    const { organizationId, projectId, environmentId } = scope;
    await this.required(() =>
      environmentId
        ? this.client.POST(
            '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/bindings',
            {
              body,
              params: {
                ...this.mutation(key),
                path: { organizationId, projectId, environmentId },
              },
            },
          )
        : this.client.POST('/api/v1/organizations/{organizationId}/projects/{projectId}/bindings', {
            body,
            params: { ...this.mutation(key), path: { organizationId, projectId } },
          }),
    );
  }
  async removeBinding(
    scope: BindingScope,
    membershipId: string,
    body: Proof,
    key: string,
  ): Promise<void> {
    const { organizationId, projectId, environmentId } = scope;
    await this.required(() =>
      environmentId
        ? this.client.POST(
            '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/bindings/{membershipId}/remove',
            {
              body,
              params: {
                ...this.mutation(key),
                path: { organizationId, projectId, environmentId, membershipId },
              },
            },
          )
        : this.client.POST(
            '/api/v1/organizations/{organizationId}/projects/{projectId}/bindings/{membershipId}/remove',
            {
              body,
              params: { ...this.mutation(key), path: { organizationId, projectId, membershipId } },
            },
          ),
    );
  }
}
