import { ModulesContainer, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';

import { AppModule } from './app.module';
import { type RouteRow, routeInventory } from './testing/route-inventory';

/**
 * ADR 0037, section 9 (#711): what stays open while a legal document waits for acceptance. Every
 * other route of an account answers `403 legal_acceptance_required` after a new version of the
 * terms, and every other change of an organization `409 dpa_acceptance_required` after a new
 * DPA. A route added here widens what an account or an organization can do without the current
 * contract: review it against the ADR.
 */
const OPEN_BEFORE_TERMS = ['POST /auth/legal/accept', 'GET /auth/session'];
const OPEN_BEFORE_DPA = [
  'POST /organizations/:organizationId/confirmations',
  'POST /organizations/:organizationId/dpa/accept',
  'POST /organizations/:organizationId/nodes/:nodeId/remove',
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
