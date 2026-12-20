/** Where each design view lives, relative to `/orgs/:organizationId`. */
export const VIEW_PATHS: Readonly<Partial<Record<string, readonly string[]>>> = {
  overview: [],
  app: ['applications'],
  new: ['new'],
  previews: ['previews'],
  servers: ['servers'],
  data: ['databases'],
  obs: ['observability'],
  audit: ['audit'],
  access: ['members'],
  integrations: ['integrations'],
  sharedvars: ['shared-variables'],
  projects: ['projects'],
  org: ['organization'],
  notifs: ['notifications'],
  profile: ['profile'],
  onboarding: ['onboarding'],
};
