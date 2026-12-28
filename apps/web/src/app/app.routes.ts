import { type Route } from '@angular/router';

import { type ComingSoon } from './dashboard/coming-soon-page';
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

/** A page of what is planned, in words: it shows no example, since nothing of it exists. */
const soon = (path: string, what: ComingSoon): Route => ({
  path,
  title: `${what.title} · Shipkeep`,
  data: { crumbs: [what.title], soon: what },
  loadComponent: () =>
    import('./dashboard/coming-soon-page').then((module) => module.ComingSoonPage),
});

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
    path: 'projects/:projectId',
    title: 'Project · Shipkeep',
    data: { crumbs: ['Projects'] },
    loadComponent: () => import('./workspace/project-page').then((module) => module.ProjectPage),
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
  soon('observability', {
    title: 'Observability',
    icon: 'activity',
    will: 'The logs and the metrics of every application and database in one place, with alerts.',
    today: 'Until then, each application and each database shows its own on its page.',
  }),
  soon('previews', {
    title: 'Previews',
    icon: 'git-pull-request',
    will: 'A temporary copy of an application for each pull request, removed once it is merged.',
    today: 'Until then, an application in a staging environment can follow a branch of its own.',
  }),
  soon('shared-variables', {
    title: 'Shared variables',
    icon: 'variable',
    will: 'Variables and secrets kept once, and used by several applications.',
    today: 'Until then, each environment keeps its own secrets.',
  }),
  soon('notifications', {
    title: 'Notifications',
    icon: 'bell',
    will: 'A message when a deployment fails, a server stops answering or a backup is late.',
    today: 'Until then, the Overview lists them under Open alerts.',
  }),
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
