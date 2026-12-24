import type { IncomingMessage } from 'node:http';

import { acceptsLargeJson, acceptsPairing, acceptsWebhook } from './body-limits';

const ID = '0190f5a8-7b1c-7e2d-8f3a-0123456789ab';
const ORGANIZATION = `/api/v1/organizations/${ID}`;
const ENVIRONMENT = `${ORGANIZATION}/projects/${ID}/environments/${ID}`;

function request(url: string, method = 'POST', contentType = 'application/json'): IncomingMessage {
  return { url, method, headers: { 'content-type': contentType } } as unknown as IncomingMessage;
}

describe('acceptsLargeJson', () => {
  it('accepts JSON posts to secrets, application writes, launches and restores in place only', () => {
    for (const path of [
      `${ENVIRONMENT}/secrets`,
      `${ENVIRONMENT}/applications`,
      `${ENVIRONMENT}/applications/${ID}/config`,
      `${ENVIRONMENT}/applications/${ID}/repository-config/preview`,
      `${ENVIRONMENT}/applications/${ID}/repository-config/changes`,
      `${ENVIRONMENT}/databases/${ID}/backups/${ID}/restore`,
      `${ORGANIZATION}/repository-applications`,
      `${ENVIRONMENT}/secrets?x=1`,
    ])
      expect(acceptsLargeJson(request(path))).toBe(true);
    expect(
      acceptsLargeJson(
        request(`${ENVIRONMENT}/secrets`, 'POST', 'application/json; charset=utf-8'),
      ),
    ).toBe(true);
  });

  it('keeps every other request on the default limit', () => {
    for (const candidate of [
      request(`${ENVIRONMENT}/secrets`, 'PUT'),
      request(`${ENVIRONMENT}/secrets`, 'POST', 'text/plain'),
      request(`${ENVIRONMENT}/secrets`, 'POST', 'application/jsonp'),
      request(`${ENVIRONMENT}/secrets/TOKEN/remove`),
      request(`${ENVIRONMENT}/settings`),
      request(`${ENVIRONMENT}/databases/${ID}/backups`),
      request(`${ENVIRONMENT}/databases/${ID}/backups/${ID}/restore/x`),
      request(`${ENVIRONMENT}/applications/${ID}/repository-config`),
      request(`${ENVIRONMENT}/applications/${ID}/repository-config/preview/x`),
      request(`${ORGANIZATION}/repository-applications/x`),
      request(`${ORGANIZATION}/repository-proposals`),
      request(`/prefix${ORGANIZATION}/repository-applications`),
      request('/api/v1/auth/register'),
      request(`${ENVIRONMENT}/secrets/../../../../auth/register`),
      request(`/api/v1/organizations/x/projects/${ID}/environments/${ID}/secrets`),
      request(`/prefix${ENVIRONMENT}/secrets`),
    ])
      expect(acceptsLargeJson(candidate)).toBe(false);
    expect(
      acceptsLargeJson({
        url: `${ENVIRONMENT}/secrets`,
        method: 'POST',
        headers: {},
      } as unknown as IncomingMessage),
    ).toBe(false);
  });
});

describe('acceptsWebhook', () => {
  it('reads GitHub deliveries raw, whatever their media type, and nothing else', () => {
    const hook = `/api/v1/webhooks/github/${ID}`;
    expect(acceptsWebhook(request(hook))).toBe(true);
    expect(
      acceptsWebhook(request(`${hook}?x=1`, 'POST', 'application/x-www-form-urlencoded')),
    ).toBe(true);
    for (const [path, method] of [
      [hook, 'GET'],
      [`${hook}/extra`, 'POST'],
      ['/api/v1/webhooks/github/not-an-id', 'POST'],
      [`${ENVIRONMENT}/secrets`, 'POST'],
    ] as const)
      expect(acceptsWebhook(request(path, method))).toBe(false);
  });
});

describe('acceptsPairing', () => {
  it('holds the routes a server without an account calls to the smallest limit', () => {
    for (const path of ['present', 'answer', 'present?x=1'])
      expect(acceptsPairing(request(`/api/v1/server-pairings/${path}`))).toBe(true);
    // Whatever the media type or the case, so that nothing falls back to the larger limit.
    expect(acceptsPairing(request('/api/v1/server-pairings/present', 'POST', 'text/plain'))).toBe(
      true,
    );
    expect(acceptsPairing(request('/API/v1/Server-Pairings/present'))).toBe(true);
    expect(acceptsPairing(request(`${ORGANIZATION}/server-pairings`))).toBe(false);
  });
});
