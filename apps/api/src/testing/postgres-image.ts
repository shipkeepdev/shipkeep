/**
 * PostgreSQL image used by every Testcontainers-based test. Pinned by digest like the CI service
 * container and deploy/dev/compose.yml (THREAT_MODEL: tool images are pinned to digests).
 * Renovate updates the three references together.
 */
export const POSTGRES_TEST_IMAGE =
  'postgres:17@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9';
