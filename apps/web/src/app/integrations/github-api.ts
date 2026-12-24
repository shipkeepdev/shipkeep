import { Injectable } from '@angular/core';

import { type Schema, WorkspaceApi } from '../workspace/workspace-api';

export type GithubApp = Schema<'GithubAppDto'>;
/** An App with the installations GitHub reported of it. */
export type InstalledGithubApp = Schema<'InstalledGithubAppDto'>;
export type GithubRepository = Schema<'GithubRepositoryDto'>;
export type GithubRepositories = Schema<'GithubRepositoriesDto'>;
export type GithubAppCreation = Schema<'GithubAppCreationDto'>;
export type ConnectedGithubApp = Schema<'ConnectedGithubAppDto'>;
export type GithubInstallation = Schema<'GithubInstallationDto'>;
export type RepositoryConnection = Schema<'RepositoryConnectionDto'>;

/**
 * The organization's GitHub Apps (ADR 0031), one for each GitHub account it deploys from (ADR
 * 0042): GitHub's manifest flow that creates them, and the repositories their installations reach.
 */
@Injectable({ providedIn: 'root' })
export class GithubApi extends WorkspaceApi {
  /** The Apps, oldest first. */
  async apps(organizationId: string): Promise<readonly InstalledGithubApp[]> {
    return (
      await this.required(() =>
        this.client.GET('/api/v1/organizations/{organizationId}/github-app', {
          params: { path: { organizationId } },
        }),
      )
    ).apps;
  }
  /** The manifest and the GitHub page to post it to; the browser then leaves for GitHub. */
  startManifest(
    organizationId: string,
    body: Schema<'StartGithubAppDto'>,
  ): Promise<GithubAppCreation> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/github-app/manifests', {
        body,
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
  }
  /**
   * The same for an App that replaces another, once its name typed gave a single-use confirmation
   * (SPEC 3.6). Nothing changes here until GitHub has created the new one.
   */
  async startReplacement(
    organizationId: string,
    app: GithubApp,
    name: string,
    where: Omit<Schema<'StartGithubAppDto'>, 'confirmation' | 'replacesAppId'>,
  ): Promise<GithubAppCreation> {
    const confirmation = await this.confirm(organizationId, 'github_app.replace', app, name);
    return this.startManifest(organizationId, { ...where, replacesAppId: app.appId, confirmation });
  }
  /** Erases an App's key, its secrets and its installations here, once its name was typed. */
  async remove(organizationId: string, app: GithubApp, name: string): Promise<void> {
    const confirmation = await this.confirm(organizationId, 'github_app.remove', app, name);
    await this.execute(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/github-app/{appId}/remove', {
        body: { confirmation },
        params: { path: { organizationId, appId: app.appId }, header: this.browser() },
      }),
    );
  }
  /** Stores the App GitHub created, from the code and state it sent back. */
  connect(
    organizationId: string,
    body: Schema<'CompleteGithubAppDto'>,
  ): Promise<ConnectedGithubApp> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/github-app', {
        body,
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
  }
  /** Asks GitHub about the installation it sent the browser back with, and records its answer. */
  checkInstallation(organizationId: string, installationId: number): Promise<GithubInstallation> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/github-app/installations', {
        body: { installationId },
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
  }
  /** The organization's Git applications, and whether an App still reaches each. */
  connections(organizationId: string): Promise<Schema<'RepositoryConnectionListDto'>> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/github-app/applications', {
        params: { path: { organizationId } },
      }),
    );
  }
  /** Connects an application to the installation that reaches its repository now. */
  connectApplication(organizationId: string, application: RepositoryConnection): Promise<unknown> {
    const { id: applicationId, projectId, environmentId } = application;
    return this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/applications/{applicationId}/repository/connect',
        {
          params: {
            path: { organizationId, projectId, environmentId, applicationId },
            header: this.browser(),
          },
        },
      ),
    );
  }
  repositories(organizationId: string): Promise<GithubRepositories> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/github-app/repositories', {
        params: { path: { organizationId } },
      }),
    );
  }
  private async confirm(
    organizationId: string,
    action: 'github_app.replace' | 'github_app.remove',
    app: GithubApp,
    name: string,
  ): Promise<string> {
    const { token } = await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
        body: { action, target: String(app.appId), name },
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
    return token;
  }
  /** Values the browser request filter replaces; required by the generated types. */
  private browser(): { Origin: string; 'X-Shipkeep-CSRF': string } {
    return { Origin: this.origin, 'X-Shipkeep-CSRF': '' };
  }
}
