import { Injectable } from '@angular/core';

import { type EnvironmentRef } from '../delivery/delivery-api';
import { type Schema, WorkspaceApi } from '../workspace/workspace-api';

export type RepositoryProposals = Schema<'RepositoryProposalsDto'>;
export type RepositoryCandidate = Schema<'RepositoryCandidateDto'>;
export type RepositoryProposal = Schema<'RepositoryProposalDto'>;
export type ProposalRequest = Schema<'RepositoryProposalRequestDto'>;
export type LaunchRequest = Schema<'LaunchApplicationDto'>;
export type LaunchedApplication = Schema<'LaunchedApplicationDto'>;
export type PendingConfigFile = Schema<'PendingConfigFileViewDto'>;

/** What a repository holds, and the application deployed from it in one request (ADR 0039). */
@Injectable({ providedIn: 'root' })
export class LaunchApi extends WorkspaceApi {
  /** The control plane gives GitHub 20 s for a reading, and writes a file after one. */
  protected override readonly timeoutMs: number = 60_000;

  /** Reads a repository through GitHub: nothing is written, cloned or run. */
  propose(organizationId: string, body: ProposalRequest): Promise<RepositoryProposals> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/repository-proposals', {
        body,
        params: { path: { organizationId } },
      }),
    );
  }

  /** `key` makes a retry answer what the first request recorded instead of doing it twice. */
  launch(organizationId: string, body: LaunchRequest, key: string): Promise<LaunchedApplication> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/repository-applications', {
        body,
        params: { ...this.mutation(key), path: { organizationId } },
      }),
    );
  }

  /** An application's first shipkeep.yml, while its branch does not hold it, as GitHub has it now. */
  pendingConfig(environment: EnvironmentRef, applicationId: string): Promise<PendingConfigFile> {
    return this.required(() =>
      this.client.GET(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/applications/{applicationId}/repository-config/creation',
        { params: { path: { ...environment, applicationId } } },
      ),
    );
  }

  /** Writes it again, or deploys the one its branch holds by now. */
  writeConfigAgain(
    environment: EnvironmentRef,
    applicationId: string,
    key: string,
  ): Promise<LaunchedApplication> {
    return this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/applications/{applicationId}/repository-config/creation',
        { params: { ...this.mutation(key), path: { ...environment, applicationId } } },
      ),
    );
  }
}
