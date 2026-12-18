import { Injectable } from '@nestjs/common';
import { legalSettings, type LegalSettings } from '@shipkeep/domain';

import { AppConfig } from '../../../platform/config/app-config';
import type { LegalSettingsSource } from '../application/legal-store';

/** The documents set in this installation's environment (`SHIPKEEP_TERMS_URL` and the others). */
@Injectable()
export class ConfiguredLegalSettings implements LegalSettingsSource {
  private readonly settings: LegalSettings;

  constructor(config: AppConfig) {
    this.settings = legalSettings({
      terms: {
        url: config.get('SHIPKEEP_TERMS_URL'),
        version: config.get('SHIPKEEP_TERMS_VERSION'),
      },
      privacy: {
        url: config.get('SHIPKEEP_PRIVACY_URL'),
        version: config.get('SHIPKEEP_PRIVACY_VERSION'),
      },
      dpa: { url: config.get('SHIPKEEP_DPA_URL'), version: config.get('SHIPKEEP_DPA_VERSION') },
    });
  }

  current(): LegalSettings {
    return this.settings;
  }
}
