import type { NextFunction, Request, Response } from 'express';

import { DomainError } from '@shipkeep/domain';

import { API_PREFIX } from './constants';
import { PROBLEM_MEDIA_TYPE, problemType, statusTitle } from './problem-details';

/** What still answers on hold: the agent that upgrades the control plane reads it. */
const ANSWERED: ReadonlySet<string> = new Set([`${API_PREFIX}/health`, `${API_PREFIX}/ready`]);

const CODE = 'control_plane_upgrading';

/** A command of the operator refused on hold: what it would write could be taken back. */
export class ControlPlaneUpgradingError extends DomainError {
  readonly kind = 'unavailable' as const;
  readonly code = CODE;

  constructor() {
    super('The control plane is being upgraded. Run the command again in a few minutes.');
  }
}

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta http-equiv="refresh" content="10">
<title>Shipkeep is being upgraded</title>
<h1>Shipkeep is being upgraded</h1>
<p>This page comes back by itself in a few minutes. Your applications keep running.</p>
</html>
`;

/**
 * The control plane on hold (ADR 0028, section 3): an upgrade starts it this way first, to check it
 * while the copy of the database can still be put back. No request reads or writes anything, so
 * that going back loses nothing.
 */
export function holdRequests(request: Request, response: Response, next: NextFunction): void {
  if ((request.method === 'GET' || request.method === 'HEAD') && ANSWERED.has(request.path)) {
    next();
    return;
  }
  response.status(503).setHeader('Retry-After', '30').setHeader('Cache-Control', 'no-store');
  if (request.accepts(['json', 'html']) === 'html') {
    response.type('html').send(PAGE);
    return;
  }
  response.type(PROBLEM_MEDIA_TYPE).send(
    JSON.stringify({
      type: problemType(CODE),
      title: statusTitle(503),
      status: 503,
      code: CODE,
      detail: 'Shipkeep is being upgraded. It answers again in a few minutes.',
    }),
  );
}
