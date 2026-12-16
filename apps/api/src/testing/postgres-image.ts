/**
 * PostgreSQL image used by every Testcontainers-based test. Pinned by digest like the CI service
 * container and deploy/dev/compose.yml (THREAT_MODEL: tool images are pinned to digests).
 * Renovate updates the three references together.
 */
export const POSTGRES_TEST_IMAGE =
  'postgres:17@sha256:2c8b5bd9fc09bfde001dd6a6f7cd19294a20be098d555b64c945a1de8a233a49';
