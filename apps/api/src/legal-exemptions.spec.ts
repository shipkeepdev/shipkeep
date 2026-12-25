import { ModulesContainer, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';

import { AppModule } from './app.module';
import {
  CONFIRMABLE_ACTIONS,
  isAccountAction,
} from './modules/confirmations/domain/confirmation-token';
import { type RouteRow, routeInventory } from './testing/route-inventory';

/**
 * ADR 0037, section 9 (#711): what stays open while a legal document waits for acceptance. Every
 * other route of an account answers `403 legal_acceptance_required` after a new version of the
 * terms, and every other change of an organization `409 dpa_acceptance_required` after a new
 * DPA. A route added here widens what an account or an organization can do without the current
 * contract: review it against the ADR.
 */
const OPEN_BEFORE_TERMS = [
  // GDPR rights never wait for a new contract: deleting and exporting the account (#709), and
  // the confirmation its deletion needs. Keeping it (`POST /auth/account/keep`) is anonymous.
  'POST /auth/account/delete',
  'POST /auth/account/export',
  'POST /auth/confirmations',
  'POST /auth/legal/accept',
  'GET /auth/session',
  // An account that alone owns an organization deletes it before it deletes itself: exporting
  // it, asking for its deletion, changing its mind, and the confirmation that deletion needs,
  // which refuses every other action while the terms wait. Never handing it over, changing its
  // members or removing its servers: the operator removes those with the organization.
  'POST /organizations/:organizationId/confirmations',
  'POST /organizations/:organizationId/delete',
  'POST /organizations/:organizationId/deletion/cancel',
  'POST /organizations/:organizationId/export',
];
const OPEN_BEFORE_DPA = [
  'POST /organizations/:organizationId/confirmations',
  // Leaving: deleting the organization, changing one's mind, and exporting it first (#255, #710).
  'POST /organizations/:organizationId/delete',
  'POST /organizations/:organizationId/deletion/cancel',
  'POST /organizations/:organizationId/dpa/accept',
  'POST /organizations/:organizationId/export',
  'POST /organizations/:organizationId/nodes/:nodeId/remove',
  // The same server at its provider, once it left Shipkeep: it stops costing (ADR 0044).
  'POST /organizations/:organizationId/server-orders/:orderId/delete-server',
];

const key = (route: RouteRow) => `${route.method} ${route.path}`;

describe('routes open before the current legal documents are accepted', () => {
  let routes: RouteRow[];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    routes = routeInventory(moduleRef.get(ModulesContainer), moduleRef.get(Reflector));
    await moduleRef.close();
  });

  it('keeps an account with terms to accept to its session and the acceptance', () => {
    expect(routes.filter((route) => route.legalExempt).map(key)).toEqual(OPEN_BEFORE_TERMS);
    // Anonymous routes are never asked: no account is known there.
    expect(routes.filter((route) => route.legalExempt && route.anonymous)).toEqual([]);
  });

  it('opens an organization to an account with terms to accept only for leaving it', () => {
    const open = routes.filter((route) => route.legalExempt && route.access?.kind === 'tenant');
    // Each is also open before the DPA and while the organization is suspended: leaving.
    for (const route of open) {
      expect(route.method, key(route)).toBe('POST');
      expect(route.dpaExempt, key(route)).toBe(true);
    }
    expect(open.map(key)).not.toContain('POST /organizations/:organizationId/nodes/:nodeId/remove');
  });

  it('opens the account confirmations only because they confirm its deletion alone', () => {
    // A new account action would pass through `POST /auth/confirmations` before the terms are
    // accepted: review it against the ADR, then add it here.
    expect(Object.keys(CONFIRMABLE_ACTIONS).filter(isAccountAction)).toEqual(['account.delete']);
  });

  it('keeps an organization without the current DPA to accepting it and leaving', () => {
    const exempt = routes.filter((route) => route.dpaExempt);
    expect(exempt.map(key)).toEqual(OPEN_BEFORE_DPA);
    // Only changes of an organization are ever held, so only they can be exempt.
    for (const route of exempt) {
      expect(route.method, key(route)).toBe('POST');
      expect(route.access?.kind, key(route)).toBe('tenant');
    }
  });
});
