/** Where each design view lives, relative to `/orgs/:organizationId`. */
export const VIEW_PATHS: Readonly<Partial<Record<string, readonly string[]>>> = {
  overview: [],
  app: ['applications'],
  new: ['new'],
  servers: ['servers'],
  data: ['databases'],
  audit: ['audit'],
  access: ['members'],
  integrations: ['integrations'],
  projects: ['projects'],
  org: ['organization'],
  profile: ['profile'],
  onboarding: ['onboarding'],
};
