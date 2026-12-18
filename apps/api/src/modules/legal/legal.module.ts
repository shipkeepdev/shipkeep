import { Module } from '@nestjs/common';

import { LegalAcceptances } from './application/legal-acceptances';
import { LEGAL_SETTINGS, LEGAL_STORE } from './application/legal-store';
import { ConfiguredLegalSettings } from './infrastructure/configured-legal-settings';
import { PrismaLegalStore } from './infrastructure/prisma-legal.store';

/**
 * Terms, privacy policy and DPA (ADR 0037, section 9). A leaf: identity asks it before each
 * request and at sign-up, organizations at their creation. Their routes live in those modules.
 */
@Module({
  providers: [
    LegalAcceptances,
    { provide: LEGAL_STORE, useClass: PrismaLegalStore },
    { provide: LEGAL_SETTINGS, useClass: ConfiguredLegalSettings },
  ],
  exports: [LegalAcceptances],
})
export class LegalModule {}
