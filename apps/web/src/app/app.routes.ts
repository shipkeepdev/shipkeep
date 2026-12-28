import { type Route } from '@angular/router';

import { AUTH_MODES } from './identity/auth-form-store';
import { authOptions } from './identity/auth-options';

const titles = {
  login: 'Sign in',
  register: 'Create account',
  'verify-email': 'Verify email',
  'request-verification': 'Send verification email',
  'forgot-password': 'Reset password',
  'reset-password': 'Choose a new password',
  mfa: 'Two-factor authentication',
  recovery: 'Recovery code',
};

const ENVIRONMENT = 'projects/:projectId/environments/:environmentId';

/** Pages inside an organization, in the dashboard frame. Paths follow `dashboard/views.ts`. */
const dashboard: Route[] = [
  {
    path: '',
    pathMatch: 'full',
    title: 'Overview · Shipkeep',
    data: { crumbs: ['Overview'] },
    loadComponent: () => import('./dashboard/overview-page').then((module) => module.OverviewPage),
  },
  {
    path: 'applications',
    title: 'Applications · Shipkeep',
    data: { crumbs: ['Applications'] },
    loadComponent: () =>
      import('./dashboard/applications-page').then((module) => module.ApplicationsPage),
  },
  {
    path: 'new',
    title: 'New resource · Shipkeep',
    data: { crumbs: ['New resource'] },
    loadComponent: () =>
      import('./dashboard/new-resource-page').then((module) => module.NewResourcePage),
  },
  { path: 'nodes', pathMatch: 'full', redirectTo: 'servers' },
  {
    path: 'servers',
    title: 'Servers · Shipkeep',
    data: { crumbs: ['Servers'] },
    loadComponent: () => import('./fleet/servers-page').then((module) => module.ServersPage),
  },
  {
    path: 'servers/new',
    title: 'Add a server · Shipkeep',
    data: { crumbs: ['Servers', 'Add a server'] },
    loadComponent: () => import('./fleet/server-add-page').then((module) => module.ServerAddPage),
  },
  {
    path: 'servers/:nodeId',
    title: 'Server · Shipkeep',
    data: { crumbs: ['Servers'] },
    loadComponent: () => import('./fleet/server-page').then((module) => module.ServerPage),
  },
  {
    path: 'new/repository',
    title: 'Deploy a repository · Shipkeep',
    data: { crumbs: ['New resource', 'Deploy a repository'] },
    loadComponent: () => import('./launch/launch-page').then((module) => module.LaunchPage),
  },
  {
    path: 'databases',
    title: 'Databases · Shipkeep',
    data: { crumbs: ['Databases'] },
    loadComponent: () => import('./data/databases-page').then((module) => module.DatabasesPage),
  },
  {
    path: 'databases/new',
    title: 'New database · Shipkeep',
    data: { crumbs: ['Databases', 'New database'] },
    loadComponent: () =>
      import('./data/database-create-page').then((module) => module.DatabaseCreatePage),
  },
  {
    path: 'audit',
    title: 'Audit log · Shipkeep',
    data: { crumbs: ['Audit log'] },
    loadComponent: () => import('./audit/audit-page').then((module) => module.AuditPage),
  },
  {
    path: 'members',
    title: 'Members & access · Shipkeep',
    data: { crumbs: ['Members & access'] },
    loadComponent: () => import('./access/members-page').then((module) => module.MembersPage),
  },
  {
    path: 'members/new',
    title: 'Add a member · Shipkeep',
    data: { crumbs: ['Members & access', 'Add a member'] },
    loadComponent: () => import('./access/member-add-page').then((module) => module.MemberAddPage),
  },
  {
    path: 'integrations',
    title: 'Integrations · Shipkeep',
    data: { crumbs: ['Integrations'] },
    loadComponent: () =>
      import('./integrations/integrations-page').then((module) => module.IntegrationsPage),
  },
  {
    // Where GitHub sends an owner back once it created the App (ADR 0031).
    path: 'integrations/github',
    title: 'GitHub App · Shipkeep',
    data: { crumbs: ['Integrations', 'GitHub'] },
    loadComponent: () =>
      import('./integrations/github-return-page').then((module) => module.GithubReturnPage),
  },
  {
    path: 'projects',
    title: 'Projects · Shipkeep',
    data: { crumbs: ['Projects'] },
    loadComponent: () => import('./dashboard/projects-page').then((module) => module.ProjectsPage),
  },
  {
    path: 'projects/new',
    title: 'New project · Shipkeep',
    data: { crumbs: ['Projects', 'New project'] },
    loadComponent: () =>
      import('./workspace/project-create-page').then((module) => module.ProjectCreatePage),
  },
  {
    path: 'projects/:projectId',
    title: 'Project · Shipkeep',
    data: { crumbs: ['Projects'] },
    loadComponent: () => import('./workspace/project-page').then((module) => module.ProjectPage),
  },
  {
    path: 'projects/:projectId/environments/new',
    title: 'New environment · Shipkeep',
    data: { crumbs: ['Projects', 'New environment'] },
    loadComponent: () =>
      import('./workspace/environment-create-page').then((module) => module.EnvironmentCreatePage),
  },
  {
    path: ENVIRONMENT,
    title: 'Environment · Shipkeep',
    data: { crumbs: ['Projects'] },
    loadComponent: () =>
      import('./workspace/environment-page').then((module) => module.EnvironmentPage),
  },
  {
    path: `${ENVIRONMENT}/applications/:applicationId/deployments/:deploymentId`,
    title: 'Deployment · Shipkeep',
    data: { crumbs: ['Applications'] },
    loadComponent: () =>
      import('./delivery/deployment-page').then((module) => module.DeploymentPage),
  },
  {
    path: `${ENVIRONMENT}/applications/:applicationId`,
    title: 'Application · Shipkeep',
    data: { crumbs: ['Applications'] },
    loadComponent: () =>
      import('./delivery/application-page').then((module) => module.ApplicationPage),
  },
  {
    path: `${ENVIRONMENT}/databases/:databaseId`,
    title: 'Database · Shipkeep',
    data: { crumbs: ['Databases'] },
    loadComponent: () => import('./data/database-page').then((module) => module.DatabasePage),
  },
  {
    path: 'organization',
    title: 'Organization · Shipkeep',
    data: { crumbs: ['Organization'] },
    loadComponent: () =>
      import('./workspace/organization-page').then((module) => module.OrganizationPage),
  },
  {
    path: 'onboarding',
    title: 'First start · Shipkeep',
    data: { crumbs: ['First start'] },
    loadComponent: () =>
      import('./workspace/first-start-page').then((module) => module.FirstStartPage),
  },
  {
    path: 'profile',
    title: 'Profile · Shipkeep',
    data: { crumbs: ['Profile'] },
    loadComponent: () => import('./identity/account-page').then((module) => module.AccountPage),
  },
  // An address of an earlier release, or one that was never a page.
  { path: '**', redirectTo: '' },
];

export const appRoutes: Route[] = [
  { path: '', pathMatch: 'full', redirectTo: 'home' },
  {
    path: 'home',
    title: 'Shipkeep',
    loadComponent: () => import('./workspace/landing-page').then((module) => module.LandingPage),
  },
  // Existing email messages use these public paths; codes are entered in the form only.
  { path: 'verify-email', pathMatch: 'full', redirectTo: 'auth/verify-email' },
  { path: 'reset-password', pathMatch: 'full', redirectTo: 'auth/reset-password' },
  ...[...AUTH_MODES, 'mfa' as const, 'recovery' as const].map((mode): Route => ({
    path: `auth/${mode}`,
    data: { mode },
    resolve: { offered: authOptions },
    title: `${titles[mode]} · Shipkeep`,
    loadComponent: () => import('./identity/auth-page').then((module) => module.AuthPage),
  })),
  { path: 'account/security', pathMatch: 'full', redirectTo: 'account?section=security' },
  {
    // Pages of the account, outside any organization.
    path: '',
    loadComponent: () => import('./shell/public-frame').then((module) => module.PublicFrame),
    children: [
      {
        path: 'orgs',
        pathMatch: 'full',
        title: 'Organizations · Shipkeep',
        loadComponent: () =>
          import('./workspace/organizations-page').then((module) => module.OrganizationsPage),
      },
      {
        path: 'orgs/new',
        pathMatch: 'full',
        title: 'New organization · Shipkeep',
        loadComponent: () =>
          import('./workspace/organization-create-page').then(
            (module) => module.OrganizationCreatePage,
          ),
      },
      {
        path: 'account',
        pathMatch: 'full',
        title: 'Account · Shipkeep',
        loadComponent: () => import('./identity/account-page').then((module) => module.AccountPage),
      },
    ],
  },
  {
    path: 'orgs/:organizationId',
    loadComponent: () =>
      import('./dashboard/dashboard-layout').then((module) => module.DashboardLayout),
    children: dashboard,
  },
  { path: '**', redirectTo: 'auth/login' },
];
