import type { IncomingMessage } from 'node:http';

import { API_PREFIX } from './constants';

/** Default cap on JSON and form bodies (SPEC 8.1). */
export const DEFAULT_BODY_LIMIT = '16kb';
/**
 * Cap for the few documents that are legitimately larger: secret values (64 KiB before JSON
 * escaping) and application configurations (64 KiB canonical). Escaping can grow a value, so the
 * parser accepts more than the domain limits, which still apply. A restore in place names every
 * application that cannot follow its database, however many they are. An application deployed in
 * one click comes with its configuration and the values of its secrets.
 */
export const LARGE_JSON_LIMIT = '256kb';

const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ENVIRONMENT = `${API_PREFIX}/organizations/${ID}/projects/${ID}/environments/${ID}`;
const LARGE_JSON_ROUTES = new RegExp(
  `^${API_PREFIX}/organizations/${ID}/repository-applications$|^${ENVIRONMENT}/(?:secrets|applications|applications/${ID}/(?:config|repository-config/(?:preview|changes))|databases/${ID}/backups/${ID}/restore)$`,
);
const JSON_MEDIA_TYPE = /^application\/json\s*(?:;|$)/i;
const WEBHOOK_ROUTES = new RegExp(`^${API_PREFIX}/webhooks/github/${ID}$`);

/** GitHub's webhook bodies: read raw, since the signature covers their exact bytes (ADR 0031). */
export const WEBHOOK_BODY_LIMIT = '1mb';

/** What a server without an account sends when it asks to join (ADR 0043). */
export const PAIRING_BODY_LIMIT = '4kb';
const PAIRING_ROUTES = new RegExp(`^${API_PREFIX}/server-pairings/`, 'i');

/** Selects the smallest JSON parser: every request to the routes a server calls to join. */
export function acceptsPairing(request: IncomingMessage): boolean {
  return PAIRING_ROUTES.test((request.url ?? '').split('?', 1)[0] ?? '');
}

/** Selects the raw parser: POST requests to a GitHub webhook route, whatever their media type. */
export function acceptsWebhook(request: IncomingMessage): boolean {
  if (request.method !== 'POST') return false;
  const path = (request.url ?? '').split('?', 1)[0] ?? '';
  return WEBHOOK_ROUTES.test(path);
}

/**
 * Selects the large JSON parser: POST requests with a JSON body to one of the large routes.
 * Every other request falls through to the default 16 KiB parser.
 */
export function acceptsLargeJson(request: IncomingMessage): boolean {
  if (request.method !== 'POST') return false;
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || !JSON_MEDIA_TYPE.test(contentType)) return false;
  const path = (request.url ?? '').split('?', 1)[0] ?? '';
  return LARGE_JSON_ROUTES.test(path);
}
